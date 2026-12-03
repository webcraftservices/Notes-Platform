import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  normalizeVector,
  generateSyntheticUnitVector,
  validateVector,
  CheckpointManager,
  BackfillLockManager,
  IncompatibleCheckpointError,
  BackfillProcessLockedError,
  embedBatchWithRetry,
  runEmbeddingBackfill,
} from "../../../../scripts/backfill-embeddings.mjs";

describe("LIM-12 — Embedding Migration, Backfill Orchestration & Reliability", () => {
  describe("1. Vector Normalization & Deterministic Synthesis", () => {
    it("normalizes an arbitrary vector to unit length (L2 norm = 1.0)", () => {
      const raw = [3, 4, 0, 0];
      const normalized = normalizeVector(raw);
      expect(normalized).toEqual([0.6, 0.8, 0, 0]);

      let sumSq = 0;
      for (const val of normalized) sumSq += val * val;
      expect(Math.abs(Math.sqrt(sumSq) - 1.0)).toBeLessThan(1e-6);
    });

    it("generates deterministic 1536-dimensional unit vectors for identical seeds", () => {
      const v1 = generateSyntheticUnitVector("test-seed-content", 1536);
      const v2 = generateSyntheticUnitVector("test-seed-content", 1536);
      expect(v1).toHaveLength(1536);
      expect(v2).toHaveLength(1536);
      expect(v1).toEqual(v2);

      let norm = 0;
      for (const val of v1) norm += val * val;
      expect(Math.abs(Math.sqrt(norm) - 1.0)).toBeLessThan(1e-5);
    });

    it("generates distinct vectors for distinct text seeds", () => {
      const vA = generateSyntheticUnitVector("thermodynamics lecture 1", 1536);
      const vB = generateSyntheticUnitVector("organic chemistry reaction", 1536);

      let dotProduct = 0;
      for (let i = 0; i < 1536; i++) {
        dotProduct += (vA[i] ?? 0) * (vB[i] ?? 0);
      }
      // Distinct random directions in 1536-D space are near-orthogonal (~0)
      expect(Math.abs(dotProduct)).toBeLessThan(0.2);
    });

    it("validates well-formed vector structures and rejects invalid embeddings", () => {
      const valid = generateSyntheticUnitVector("valid seed", 1536);
      expect(validateVector(valid, 1536)).toBe(true);

      // Rejects non-array
      expect(() => validateVector("not an array" as any, 1536)).toThrow(/Embedding must be an array/);

      // Rejects dimensionality mismatch
      expect(() => validateVector([0.1, 0.2], 1536)).toThrow(/Embedding dimension mismatch/);

      // Rejects NaN and Infinite values
      const nanVec = [...valid];
      nanVec[10] = NaN;
      expect(() => validateVector(nanVec, 1536)).toThrow(/Invalid non-finite vector element/);

      const infVec = [...valid];
      infVec[20] = Infinity;
      expect(() => validateVector(infVec, 1536)).toThrow(/Invalid non-finite vector element/);

      // Rejects all-zero vectors
      const zeroVec = new Array(1536).fill(0);
      expect(() => validateVector(zeroVec, 1536)).toThrow(/Degenerate zero-vector/);
    });
  });

  describe("2. CheckpointManager, Scope Integrity & Lockfile Safety", () => {
    let tmpDir: string;
    let checkpointFile: string;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zenote-checkpoint-"));
      checkpointFile = path.join(tmpDir, "backfill-checkpoint.json");
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("returns default empty state when checkpoint file does not exist", () => {
      const manager = new CheckpointManager(checkpointFile);
      const state = manager.load();
      expect(state.lastMaterialChunkId).toBeNull();
      expect(state.lastNoteChunkId).toBeNull();
      expect(state.processedCount).toBe(0);
    });

    it("persists and restores cursor progress atomically", () => {
      const manager = new CheckpointManager(checkpointFile);
      manager.save({
        lastMaterialChunkId: "chunk_mat_999",
        lastNoteChunkId: null,
        processedCount: 999,
      });

      const loaded = manager.load();
      expect(loaded.lastMaterialChunkId).toBe("chunk_mat_999");
      expect(loaded.processedCount).toBe(999);
    });

    it("recovers gracefully from corrupted JSON checkpoint file", () => {
      fs.writeFileSync(checkpointFile, "{ invalid json content ...", "utf8");
      const manager = new CheckpointManager(checkpointFile);
      const state = manager.load();
      expect(state.lastMaterialChunkId).toBeNull();
      expect(state.processedCount).toBe(0);
    });

    it("resets checkpoint file on demand", () => {
      const manager = new CheckpointManager(checkpointFile);
      manager.save({ lastMaterialChunkId: "chunk_123", processedCount: 10 });
      expect(fs.existsSync(checkpointFile)).toBe(true);

      manager.reset();
      expect(fs.existsSync(checkpointFile)).toBe(false);
    });

    it("detects scope mismatch (database, model, or dimensions) and rejects incompatible checkpoint", () => {
      const manager = new CheckpointManager(checkpointFile);
      manager.save({
        version: 1,
        scope: {
          databaseHash: "db_hash_production",
          model: "text-embedding-3-small",
          dimensions: 1536,
        },
        lastMaterialChunkId: "chunk_100",
        processedCount: 100,
      });

      // Different database hash throws IncompatibleCheckpointError
      expect(() => {
        manager.load({
          databaseHash: "db_hash_staging",
          model: "text-embedding-3-small",
          dimensions: 1536,
        });
      }).toThrow(IncompatibleCheckpointError);

      // Different model throws
      expect(() => {
        manager.load({
          databaseHash: "db_hash_production",
          model: "text-embedding-3-large",
          dimensions: 1536,
        });
      }).toThrow(IncompatibleCheckpointError);

      // Matching scope succeeds
      const state = manager.load({
        databaseHash: "db_hash_production",
        model: "text-embedding-3-small",
        dimensions: 1536,
      });
      expect(state.lastMaterialChunkId).toBe("chunk_100");
    });

    it("acquires and releases process lock, preventing concurrent executions", () => {
      const lockFile = path.join(tmpDir, "test.lock");
      const lock1 = new BackfillLockManager(lockFile);
      lock1.acquire();
      expect(fs.existsSync(lockFile)).toBe(true);

      // Second lock manager cannot acquire active lock
      const lock2 = new BackfillLockManager(lockFile);
      expect(() => lock2.acquire()).toThrow(BackfillProcessLockedError);

      // Releasing lock allows subsequent acquisition
      lock1.release();
      expect(fs.existsSync(lockFile)).toBe(false);
      expect(() => lock2.acquire()).not.toThrow();
      lock2.release();
    });

    it("rejects lock held by remote host without testing local process liveness", () => {
      const lockFile = path.join(tmpDir, "remote.lock");
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          pid: 999999,
          hostname: "remote-worker-node-42",
          acquiredAt: new Date().toISOString(),
        })
      );

      const manager = new BackfillLockManager(lockFile);
      expect(() => manager.acquire()).toThrow(BackfillProcessLockedError);
      expect(() => manager.acquire()).toThrow(/remote host 'remote-worker-node-42'/);
    });

    it("safely unlinks expired lock from remote host if older than staleLockTimeoutMs", () => {
      const lockFile = path.join(tmpDir, "stale-remote.lock");
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          pid: 999999,
          hostname: "remote-worker-node-42",
          acquiredAt: twoHoursAgo,
        })
      );

      const manager = new BackfillLockManager(lockFile, { staleLockTimeoutMs: 60 * 60 * 1000 });
      expect(() => manager.acquire()).not.toThrow();
      manager.release();
    });

    it("ownership-safe release does not unlink a lockfile belonging to another process or host", () => {
      const lockFile = path.join(tmpDir, "ownership.lock");
      const manager = new BackfillLockManager(lockFile);
      manager.acquire();
      expect(fs.existsSync(lockFile)).toBe(true);

      // Overwrite lock with another process/host identity
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          pid: 12345,
          hostname: "another-host-99",
          acquiredAt: new Date().toISOString(),
        })
      );

      // First manager attempts release — must NOT unlink other process's lock
      manager.release();
      expect(fs.existsSync(lockFile)).toBe(true);
      fs.unlinkSync(lockFile);
    });
  });

  describe("3. Batch Retry & Exponential Backoff", () => {
    it("returns embedding result immediately on first successful attempt", async () => {
      const mockEmbed = vi.fn().mockResolvedValue([[0.1, 0.2]]);
      const result = await embedBatchWithRetry(mockEmbed, ["text 1"]);
      expect(result).toEqual([[0.1, 0.2]]);
      expect(mockEmbed).toHaveBeenCalledTimes(1);
    });

    it("retries on transient failure with exponential backoff and succeeds", async () => {
      let callCount = 0;
      const mockEmbed = vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount < 3) {
          const err = new Error("Rate limit exceeded") as Error & { status?: number };
          err.status = 429;
          throw err;
        }
        return [[0.5, 0.5]];
      });

      const result = await embedBatchWithRetry(mockEmbed, ["retry text"], {
        maxAttempts: 4,
        initialDelayMs: 10,
      });
      expect(result).toEqual([[0.5, 0.5]]);
      expect(callCount).toBe(3);
    });

    it("throws error after exhausting max retry attempts", async () => {
      const mockEmbed = vi.fn().mockRejectedValue(new Error("Persistent 500 API failure"));
      await expect(
        embedBatchWithRetry(mockEmbed, ["failing text"], { maxAttempts: 3, initialDelayMs: 5 })
      ).rejects.toThrow(/Persistent 500 API failure/);
      expect(mockEmbed).toHaveBeenCalledTimes(3);
    });
  });

  describe("4. Backfill Orchestration & Pagination Mechanics", () => {
    let tmpDir: string;
    let checkpointFile: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zenote-backfill-test-"));
      checkpointFile = path.join(tmpDir, "checkpoint.json");
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("orchestrates batching, cursor progression, and updates via mock Prisma", async () => {
      const mockChunks = [
        { id: "chunk_01", content: "Chunk 1 content" },
        { id: "chunk_02", content: "Chunk 2 content" },
        { id: "chunk_03", content: "Chunk 3 content" },
      ];

      let queryCallCount = 0;
      const mockPrisma = {
        $queryRaw: vi.fn().mockImplementation(async () => {
          queryCallCount++;
          if (queryCallCount === 1) return mockChunks;
          return []; // Second call returns empty array, terminating cursor loop
        }),
        $transaction: vi.fn().mockImplementation(async (cb: (tx: any) => Promise<any>) => {
          return cb({ $executeRaw: vi.fn().mockResolvedValue(1) });
        }),
        $disconnect: vi.fn(),
      };

      const progressEvents: any[] = [];
      const stats = await runEmbeddingBackfill({
        prisma: mockPrisma as any,
        targetTables: ["MaterialChunk"],
        batchSize: 10,
        delayMs: 0,
        checkpointFile,
        onProgress: (p: any) => progressEvents.push(p),
      });

      expect(stats.materialChunksProcessed).toBe(3);
      expect(progressEvents.length).toBe(1);
      expect(progressEvents[0].lastId).toBe("chunk_03");

      const manager = new CheckpointManager(checkpointFile);
      const savedState = manager.load();
      expect(savedState.lastMaterialChunkId).toBe("chunk_03");
      expect(savedState.processedCount).toBe(3);
    });

    it("runs in dry-run mode without invoking transaction or write queries", async () => {
      const mockChunks = [{ id: "chunk_dry_1", content: "Dry run text" }];

      let queryCount = 0;
      const mockPrisma = {
        $queryRaw: vi.fn().mockImplementation(async () => {
          queryCount++;
          return queryCount === 1 ? mockChunks : [];
        }),
        $transaction: vi.fn(),
        $disconnect: vi.fn(),
      };

      const stats = await runEmbeddingBackfill({
        prisma: mockPrisma as any,
        targetTables: ["NoteChunk"],
        dryRun: true,
        checkpointFile,
      });

      expect(stats.noteChunksProcessed).toBe(1);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("rejects unpermitted target tables", async () => {
      const mockPrisma = {
        $queryRaw: vi.fn(),
        $transaction: vi.fn(),
        $disconnect: vi.fn(),
      };

      await expect(
        runEmbeddingBackfill({
          prisma: mockPrisma as any,
          targetTables: ["User" as any],
          checkpointFile,
          skipLock: true,
        })
      ).rejects.toThrow(/Target table 'User' is not permitted/);
    });

    it("tracks failed batch IDs and advances cursor to prevent infinite retry loops", async () => {
      const mockChunks = [
        { id: "chunk_bad_1", content: "Malformed chunk content" },
      ];

      let queryCount = 0;
      const mockPrisma = {
        $queryRaw: vi.fn().mockImplementation(async () => {
          queryCount++;
          return queryCount === 1 ? mockChunks : [];
        }),
        $transaction: vi.fn().mockRejectedValue(new Error("Database write error")),
        $disconnect: vi.fn(),
      };

      const stats = await runEmbeddingBackfill({
        prisma: mockPrisma as any,
        targetTables: ["MaterialChunk"],
        checkpointFile,
        skipLock: true,
        failFast: false,
      });

      expect(stats.failedBatches).toBe(1);
      expect(stats.failedChunkCount).toBe(1);

      const manager = new CheckpointManager(checkpointFile);
      const state = manager.load();
      expect(state.lastMaterialChunkId).toBe("chunk_bad_1");
      expect(state.failedChunkIds).toContain("chunk_bad_1");
    });

    it("recovers failed chunks on a subsequent pass without permanently skipping records", async () => {
      // Pre-seed checkpoint with a failed chunk
      const manager = new CheckpointManager(checkpointFile);
      manager.save({
        version: 1,
        lastMaterialChunkId: "chunk_01",
        lastNoteChunkId: null,
        processedCount: 1,
        failedChunkIds: ["chunk_failed_01"],
        completedAt: null,
      });

      const mockFailedRow = [{ id: "chunk_failed_01", content: "Recovered content" }];
      let mainQueryCount = 0;
      const mockPrisma = {
        $queryRaw: vi.fn().mockImplementation(async () => {
          mainQueryCount++;
          // First call for main cursor: no new rows
          if (mainQueryCount === 1) return [];
          // Second call in recovery pass: returns the failed chunk
          return mockFailedRow;
        }),
        $executeRaw: vi.fn().mockResolvedValue(1),
        $disconnect: vi.fn(),
      };

      const stats = await runEmbeddingBackfill({
        prisma: mockPrisma as any,
        targetTables: ["MaterialChunk"],
        checkpointFile,
        skipLock: true,
      });

      expect(stats.recoveredChunkCount).toBe(1);
      const updatedState = manager.load();
      expect(updatedState.failedChunkIds).not.toContain("chunk_failed_01");
      expect(updatedState.failedChunkIds.length).toBe(0);
    });
  });
});
