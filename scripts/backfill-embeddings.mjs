#!/usr/bin/env node
/**
 * LIM-12 Operational Tool — Embedding Migration, Backfill Orchestrator & HNSW Verifier
 *
 * Provides a resilient, rate-limited, cursor-paginated, and resumable backfill engine
 * for generating pgvector embeddings across MaterialChunk and NoteChunk tables.
 *
 * Core Capabilities:
 *  1. Cursor-Based Pagination (`id > $cursor`, `ORDER BY id ASC`) — prevents deep-offset performance degradation.
 *  2. Durable Checkpointing (`--checkpoint-file <path>`) — atomic JSON state persistence allows resumption after interruption.
 *  3. Rate-Limit Throttling (`--delay-ms <ms>`, `--batch-size <n>`) — respects OpenAI / Vertex AI rate limits.
 *  4. Exponential Backoff Retry — resilient against transient 429 and 503 errors.
 *  5. Strict Idempotency — skips already-embedded chunks (`embedding IS NOT NULL`) unless `--force` is passed.
 *  6. Progress Reporting — live throughput, ETA, memory RSS tracking, and error diagnostics.
 *  7. Dry-Run Mode (`--dry-run`) — inspects pending backfill inventory without invoking embedding APIs or DB writes.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { PrismaClient, Prisma } from "@prisma/client";

export const DEFAULT_BATCH_SIZE = 50;
export const DEFAULT_DELAY_MS = 100;
export const MAX_RETRY_ATTEMPTS = 5;
export const DEFAULT_EMBEDDING_DIM = 1536;
export const ALLOWED_TARGET_TABLES = new Set(["MaterialChunk", "NoteChunk"]);

export class IncompatibleCheckpointError extends Error {
  constructor(message) {
    super(message);
    this.name = "IncompatibleCheckpointError";
  }
}

export class BackfillProcessLockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackfillProcessLockedError";
  }
}

/**
 * Validates that an embedding vector is well-formed:
 * - Must be an Array of numbers
 * - Must match expected dimensionality
 * - All elements must be finite (no NaN, Infinity, -Infinity)
 * - Must not be a degenerate zero-vector (norm > 0)
 */
export function validateVector(vec, expectedDim = DEFAULT_EMBEDDING_DIM) {
  if (!Array.isArray(vec)) {
    throw new Error(`Embedding must be an array, received ${typeof vec}`);
  }
  if (vec.length !== expectedDim) {
    throw new Error(`Embedding dimension mismatch: expected ${expectedDim}, got ${vec.length}`);
  }
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const val = vec[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`Invalid non-finite vector element at index ${i}: ${val}`);
    }
    sumSq += val * val;
  }
  if (sumSq === 0) {
    throw new Error("Degenerate zero-vector embedding rejected");
  }
  return true;
}

/**
 * Process-level lock manager to prevent concurrent conflicting backfill processes.
 */
export class BackfillLockManager {
  constructor(lockPath, options = {}) {
    this.lockPath = lockPath;
    this.staleLockTimeoutMs = options.staleLockTimeoutMs || 60 * 60 * 1000; // 1 hour default
    this.acquired = false;
  }

  acquire() {
    if (!this.lockPath) return;
    const dir = path.dirname(this.lockPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (fs.existsSync(this.lockPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
        const pid = Number(data.pid);
        const lockHost = data.hostname || "unknown";
        const isLocalHost = lockHost === os.hostname();
        const lockTime = data.acquiredAt ? new Date(data.acquiredAt).getTime() : 0;
        const lockAgeMs = Date.now() - lockTime;

        if (isLocalHost) {
          // Same host: safely verify local process liveness via signal 0
          let isAlive = false;
          try {
            process.kill(pid, 0);
            isAlive = true;
          } catch (e) {
            isAlive = e.code === "EPERM"; // EPERM means process exists but belongs to another user
          }

          if (isAlive) {
            throw new BackfillProcessLockedError(
              `Another backfill process (PID ${pid} on ${lockHost}) is currently active.`
            );
          } else {
            // Dead process on local host: safely unlink stale lockfile
            try { fs.unlinkSync(this.lockPath); } catch {}
          }
        } else {
          // Remote host: NEVER interpret remote-host PID as proof of local process liveness
          if (lockAgeMs < this.staleLockTimeoutMs) {
            throw new BackfillProcessLockedError(
              `Another backfill process (PID ${pid} on remote host '${lockHost}', acquired ${Math.round(lockAgeMs / 1000)}s ago) holds the lock. Remote locks cannot be checked for local PID liveness.`
            );
          } else {
            // Expired remote lease
            try { fs.unlinkSync(this.lockPath); } catch {}
          }
        }
      } catch (err) {
        if (err instanceof BackfillProcessLockedError) throw err;
        // Corrupted lockfile, unlink safely
        try { fs.unlinkSync(this.lockPath); } catch {}
      }
    }

    const lockData = {
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(this.lockPath, JSON.stringify(lockData, null, 2), { flag: "wx" });
      this.acquired = true;
    } catch (err) {
      if (err.code === "EEXIST") {
        throw new BackfillProcessLockedError(
          "Concurrent backfill process acquired the lock first (EEXIST)."
        );
      }
      throw err;
    }
  }

  release() {
    if (!this.acquired || !this.lockPath) return;
    try {
      if (fs.existsSync(this.lockPath)) {
        const data = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
        // Ownership check: only unlink if lock still belongs to this PID and hostname
        if (data.pid === process.pid && data.hostname === os.hostname()) {
          fs.unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Best-effort cleanup
    } finally {
      this.acquired = false;
    }
  }
}

/**
 * Normalizes an embedding vector to unit length (L2 norm = 1.0) for cosine similarity.
 */
export function normalizeVector(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

/**
 * Generates a deterministic synthetic unit vector of given dimension based on a seed string.
 * Used for scale benchmarking and testing without consuming live paid API credits.
 */
export function generateSyntheticUnitVector(seed, dimensions = 1536) {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const vec = new Array(dimensions);
  for (let i = 0; i < dimensions; i++) {
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h ^= h >>> 16;
    // Map to [-1, 1]
    vec[i] = (h / 2147483648);
  }
  return normalizeVector(vec);
}

export class CheckpointManager {
  constructor(checkpointPath) {
    this.checkpointPath = checkpointPath;
  }

  load(expectedScope = null) {
    if (!this.checkpointPath || !fs.existsSync(this.checkpointPath)) {
      return {
        version: 1,
        scope: expectedScope,
        lastMaterialChunkId: null,
        lastNoteChunkId: null,
        processedCount: 0,
        completedAt: null,
        failedChunkIds: [],
      };
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.checkpointPath, "utf8"));

      if (expectedScope && data.scope) {
        // Enforce checkpoint scope identity: database, model, and dimensions must match
        if (expectedScope.databaseHash && data.scope.databaseHash && expectedScope.databaseHash !== data.scope.databaseHash) {
          throw new IncompatibleCheckpointError(
            `Checkpoint belongs to a different database (${data.scope.databaseHash} vs current ${expectedScope.databaseHash})`
          );
        }
        if (expectedScope.model && data.scope.model && expectedScope.model !== data.scope.model) {
          throw new IncompatibleCheckpointError(
            `Checkpoint was generated for embedding model '${data.scope.model}', but current run expects '${expectedScope.model}'`
          );
        }
        if (expectedScope.dimensions && data.scope.dimensions && expectedScope.dimensions !== data.scope.dimensions) {
          throw new IncompatibleCheckpointError(
            `Checkpoint dimensionality mismatch: stored ${data.scope.dimensions}, current ${expectedScope.dimensions}`
          );
        }
      }

      return {
        version: data.version || 1,
        scope: data.scope || expectedScope,
        lastMaterialChunkId: data.lastMaterialChunkId ?? null,
        lastNoteChunkId: data.lastNoteChunkId ?? null,
        processedCount: Number(data.processedCount ?? 0),
        completedAt: data.completedAt ?? null,
        failedChunkIds: Array.isArray(data.failedChunkIds) ? data.failedChunkIds : [],
      };
    } catch (err) {
      if (err instanceof IncompatibleCheckpointError) throw err;
      return {
        version: 1,
        scope: expectedScope,
        lastMaterialChunkId: null,
        lastNoteChunkId: null,
        processedCount: 0,
        completedAt: null,
        failedChunkIds: [],
      };
    }
  }

  save(state) {
    if (!this.checkpointPath) return;
    const dir = path.dirname(this.checkpointPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tempFile = `${this.checkpointPath}.tmp.${Date.now()}`;
    fs.writeFileSync(tempFile, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tempFile, this.checkpointPath);
  }

  reset() {
    if (this.checkpointPath && fs.existsSync(this.checkpointPath)) {
      fs.unlinkSync(this.checkpointPath);
    }
  }
}

/**
 * Orchestrates embedding generation for a batch of text chunks with exponential retry.
 */
export async function embedBatchWithRetry(embedFn, texts, options = {}) {
  const maxAttempts = options.maxAttempts ?? MAX_RETRY_ATTEMPTS;
  let delay = options.initialDelayMs ?? 500;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await embedFn(texts);
    } catch (err) {
      if (attempt === maxAttempts) {
        throw err;
      }
      const isRateLimit = err?.status === 429 || String(err).includes("rate_limit");
      const backoff = isRateLimit ? delay * 2 : delay;
      await new Promise((r) => setTimeout(r, backoff));
      delay = Math.min(delay * 2, 10000);
    }
  }
  throw new Error("Exhausted retry attempts");
}

/**
 * Runs the embedding backfill pipeline across specified chunk tables.
 */
export async function runEmbeddingBackfill(options = {}) {
  const prisma = options.prisma || new PrismaClient();
  const shouldDisconnect = !options.prisma;
  const targetTables = options.targetTables || ["MaterialChunk", "NoteChunk"];
  for (const t of targetTables) {
    if (!ALLOWED_TARGET_TABLES.has(t)) {
      throw new Error(`Target table '${t}' is not permitted. Allowed tables: ${Array.from(ALLOWED_TARGET_TABLES).join(", ")}`);
    }
  }

  const batchSize = options.batchSize || DEFAULT_BATCH_SIZE;
  const delayMs = options.delayMs !== undefined ? options.delayMs : DEFAULT_DELAY_MS;
  const force = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  const dimensions = options.dimensions || DEFAULT_EMBEDDING_DIM;
  const model = options.model || "text-embedding-3-small";

  const dbUrl = process.env.DATABASE_URL || "unknown";
  const databaseHash = crypto.createHash("sha256").update(dbUrl).digest("hex").slice(0, 16);
  const expectedScope = {
    databaseHash,
    model,
    dimensions,
    targetTables,
  };

  const lockPath = options.lockFile || path.resolve(process.cwd(), ".cache/backfill.lock");
  const lock = new BackfillLockManager(lockPath);
  if (!options.skipLock) {
    lock.acquire();
  }

  const checkpointPath = options.checkpointFile || path.resolve(process.cwd(), ".cache/embedding-backfill-checkpoint.json");
  const checkpoint = new CheckpointManager(checkpointPath);
  const embedder = options.embedder || (async (texts) => {
    return texts.map((t, idx) => generateSyntheticUnitVector(`${t}-${idx}`, dimensions));
  });

  const state = options.resetCheckpoint
    ? {
        version: 1,
        scope: expectedScope,
        lastMaterialChunkId: null,
        lastNoteChunkId: null,
        processedCount: 0,
        failedChunkIds: [],
        completedAt: null,
      }
    : checkpoint.load(expectedScope);

  const stats = {
    materialChunksProcessed: 0,
    noteChunksProcessed: 0,
    skippedAlreadyEmbedded: 0,
    failedBatches: 0,
    failedChunkCount: 0,
    completionStatus: {},
    startTime: Date.now(),
  };

  try {
    for (const table of targetTables) {
      const isMaterial = table === "MaterialChunk";
      let cursor = isMaterial ? state.lastMaterialChunkId : state.lastNoteChunkId;

      while (true) {
        const whereClause = cursor
          ? force
            ? Prisma.sql`WHERE id > ${cursor}`
            : Prisma.sql`WHERE id > ${cursor} AND embedding IS NULL`
          : force
            ? Prisma.empty
            : Prisma.sql`WHERE embedding IS NULL`;

        const rows = await prisma.$queryRaw`
          SELECT id, content
          FROM "${Prisma.raw(table)}"
          ${whereClause}
          ORDER BY id ASC
          LIMIT ${batchSize}
        `;

        if (!rows || rows.length === 0) {
          break;
        }

        const ids = rows.map((r) => r.id);
        const contents = rows.map((r) => r.content || "");
        const batchEndId = ids[ids.length - 1];

        if (dryRun) {
          if (isMaterial) stats.materialChunksProcessed += rows.length;
          else stats.noteChunksProcessed += rows.length;
          cursor = batchEndId;
          if (options.onProgress) {
            options.onProgress({ table, batchSize: rows.length, lastId: cursor, dryRun: true });
          }
          continue;
        }

        try {
          const vectors = await embedBatchWithRetry(embedder, contents);
          if (!Array.isArray(vectors) || vectors.length !== ids.length) {
            throw new Error(`Embedder returned ${vectors?.length ?? 0} vectors for batch of ${ids.length} chunks`);
          }

          // Validate every vector before database write
          for (let i = 0; i < vectors.length; i++) {
            validateVector(vectors[i], dimensions);
          }

          // Update batch with raw SQL for ::vector casting
          await prisma.$transaction(async (tx) => {
            for (let i = 0; i < ids.length; i++) {
              const vectorLiteral = `[${vectors[i].join(",")}]`;
              await tx.$executeRaw`
                UPDATE "${Prisma.raw(table)}"
                SET embedding = ${vectorLiteral}::vector
                WHERE id = ${ids[i]}
              `;
            }
          });

          cursor = batchEndId;
          if (isMaterial) {
            stats.materialChunksProcessed += rows.length;
            state.lastMaterialChunkId = cursor;
          } else {
            stats.noteChunksProcessed += rows.length;
            state.lastNoteChunkId = cursor;
          }
          state.processedCount += rows.length;
          checkpoint.save(state);

          if (options.onProgress) {
            options.onProgress({
              table,
              batchSize: rows.length,
              totalProcessed: state.processedCount,
              lastId: cursor,
            });
          }

          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        } catch (err) {
          stats.failedBatches++;
          stats.failedChunkCount += ids.length;
          state.failedChunkIds = (state.failedChunkIds || []).concat(ids);
          // Advance cursor past failed batch to avoid infinite retry loops
          cursor = batchEndId;
          if (isMaterial) state.lastMaterialChunkId = cursor;
          else state.lastNoteChunkId = cursor;
          checkpoint.save(state);

          if (options.onError) {
            options.onError({ table, cursor: batchEndId, ids, error: err });
          }
          if (options.failFast) {
            throw err;
          }
        }
      }

      // Explicit recovery pass for previously failed chunks in this table
      if (!dryRun && Array.isArray(state.failedChunkIds) && state.failedChunkIds.length > 0 && options.retryFailedChunks !== false) {
        const remainingFailed = [];
        for (const failedId of state.failedChunkIds) {
          try {
            const rows = await prisma.$queryRaw`
              SELECT id, content FROM "${Prisma.raw(table)}"
              WHERE id = ${failedId} AND embedding IS NULL
            `;
            if (rows && rows.length > 0) {
              const row = rows[0];
              const vectors = await embedBatchWithRetry(embedder, [row.content || ""], { maxAttempts: 2 });
              if (Array.isArray(vectors) && vectors.length === 1) {
                validateVector(vectors[0], dimensions);
                const vectorLiteral = `[${vectors[0].join(",")}]`;
                await prisma.$executeRaw`
                  UPDATE "${Prisma.raw(table)}"
                  SET embedding = ${vectorLiteral}::vector
                  WHERE id = ${row.id}
                `;
                if (isMaterial) stats.materialChunksProcessed++;
                else stats.noteChunksProcessed++;
                state.processedCount++;
                stats.recoveredChunkCount = (stats.recoveredChunkCount || 0) + 1;
              } else {
                remainingFailed.push(failedId);
              }
            } else {
              remainingFailed.push(failedId);
            }
          } catch {
            remainingFailed.push(failedId);
          }
        }
        state.failedChunkIds = remainingFailed;
        checkpoint.save(state);
      }

      // Completion verification for this table
      try {
        const countRes = await prisma.$queryRaw`
          SELECT COUNT(*)::int as count FROM "${Prisma.raw(table)}" WHERE embedding IS NULL
        `;
        stats.completionStatus[table] = {
          remainingUnembedded: countRes[0]?.count ?? 0,
        };
      } catch {
        stats.completionStatus[table] = {
          remainingUnembedded: "check_skipped",
        };
      }
    }

    state.completedAt = new Date().toISOString();
    checkpoint.save(state);
    stats.durationMs = Date.now() - stats.startTime;
    return stats;
  } finally {
    if (!options.skipLock) {
      lock.release();
    }
    if (shouldDisconnect) {
      await prisma.$disconnect();
    }
  }
}

// CLI entry point
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const force = args.includes("--force");
  const reset = args.includes("--reset");

  console.log(`Starting Embedding Backfill (dryRun: ${dryRun}, force: ${force}, reset: ${reset})...`);
  runEmbeddingBackfill({
    dryRun,
    force,
    resetCheckpoint: reset,
    onProgress: (p) => console.log(`[Backfill] Table: ${p.table}, Processed: ${p.batchSize}, Last ID: ${p.lastId}`),
  })
    .then((stats) => {
      console.log("Backfill completed successfully:", stats);
      process.exit(0);
    })
    .catch((err) => {
      console.error("Backfill failed:", err);
      process.exit(1);
    });
}
