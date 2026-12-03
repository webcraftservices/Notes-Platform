#!/usr/bin/env node
/**
 * LIM-12 Real PostgreSQL / pgvector Scale Benchmark & HNSW Verifier
 *
 * Connects to an ISOLATED test database (strictly guarded against production / shared DBs),
 * verifies pgvector extension, creates a temporary test table, builds an HNSW index,
 * inserts 1536-D normalized vector batches, runs EXPLAIN (ANALYZE, BUFFERS) cosine distance queries (<=>),
 * measures real index scan latency vs sequential scan, and cleans up the test table.
 *
 * If ISOLATED_TEST_DATABASE_URL is not configured, logs a clear diagnostic notice
 * and exits cleanly without modifying any data.
 */

import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { generateSyntheticUnitVector } from "./backfill-embeddings.mjs";

const DEFAULT_TEST_RECORD_COUNT = 10000;
const BATCH_SIZE = 100;

export async function runPgvectorScaleBenchmark(options = {}) {
  const testDbUrl = options.databaseUrl || process.env.ISOLATED_TEST_DATABASE_URL;
  const targetRecordCount = options.recordCount || DEFAULT_TEST_RECORD_COUNT;
  const m = options.m || 16;
  const efConstruction = options.efConstruction || 64;
  const efSearch = options.efSearch || 40;

  console.log("================================================================");
  console.log("Zenote LIM-12 Live PostgreSQL / pgvector HNSW Scale Benchmark");
  console.log("================================================================");

  if (!testDbUrl) {
    console.log("\n[Notice] ISOLATED_TEST_DATABASE_URL is not set in this environment.");
    console.log("  -> Live PostgreSQL / pgvector HNSW benchmark is deferred to an isolated container / CI runner.");
    console.log("  -> In-memory simulation benchmark is available via: node scripts/benchmark-embedding-scale.mjs");
    console.log("  -> To run against an isolated test database:");
    console.log("     export ISOLATED_TEST_DATABASE_URL=\"postgresql://postgres:postgres@127.0.0.1:5433/zenote_test\"");
    console.log("     node scripts/benchmark-pgvector-scale.mjs --records 10000\n");
    return { status: "SKIPPED_NO_ISOLATED_DB", benchmarkType: "LIVE_PGVECTOR_HNSW" };
  }

  // Safety checks
  const lowerUrl = testDbUrl.toLowerCase();
  if (lowerUrl.includes("prod") || lowerUrl.includes("live") || lowerUrl.includes("neondb")) {
    console.error("[SECURITY ERROR] Test database URL contains forbidden production keywords. Aborting.");
    return { status: "BLOCKED_UNSAFE_DB" };
  }

  console.log(`\nConnecting to isolated test database: ${testDbUrl.replace(/:[^:@]+@/, ":****@")}...`);
  const prisma = new PrismaClient({
    datasources: { db: { url: testDbUrl } },
  });

  const tableName = `zenote_bench_${Date.now()}`;

  try {
    // 1. Verify extension
    console.log("[Stage 1/6] Verifying pgvector extension...");
    await prisma.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS vector;`);

    // 2. Create test table
    console.log(`[Stage 2/6] Creating temporary benchmark table "${tableName}"...`);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE "${tableName}" (
        id SERIAL PRIMARY KEY,
        content TEXT NOT NULL,
        embedding vector(1536)
      );
    `);

    // 3. Insert records
    console.log(`[Stage 3/6] Inserting ${targetRecordCount} 1536-D vector records in batches of ${BATCH_SIZE}...`);
    const startInsert = performance.now();
    for (let i = 0; i < targetRecordCount; i += BATCH_SIZE) {
      const batchValues = [];
      const currentBatchLimit = Math.min(i + BATCH_SIZE, targetRecordCount);
      for (let j = i; j < currentBatchLimit; j++) {
        const text = `Lecture note chunk #${j} thermodynamics physics entropy statistical mechanics`;
        const vec = generateSyntheticUnitVector(text, 1536);
        batchValues.push(`('${text}', '[${vec.join(",")}]'::vector)`);
      }
      await prisma.$executeRawUnsafe(`
        INSERT INTO "${tableName}" (content, embedding)
        VALUES ${batchValues.join(",")};
      `);
    }
    const insertDuration = (performance.now() - startInsert) / 1000;
    const insertThroughput = Math.round(targetRecordCount / insertDuration);
    console.log(`  -> Inserted ${targetRecordCount} vectors in ${insertDuration.toFixed(2)}s (${insertThroughput} vec/sec)`);

    // 4. Measure Table Size
    const tableSizeRes = await prisma.$queryRawUnsafe(`
      SELECT pg_size_pretty(pg_total_relation_size('${tableName}')) as total_size;
    `);
    const initialTableSize = tableSizeRes[0]?.total_size || "unknown";
    console.log(`  -> Table size before index: ${initialTableSize}`);

    // 5. Build HNSW Index
    console.log(`[Stage 4/6] Building HNSW cosine distance index (m=${m}, ef_construction=${efConstruction})...`);
    const startIndex = performance.now();
    await prisma.$executeRawUnsafe(`
      CREATE INDEX "idx_${tableName}_hnsw"
      ON "${tableName}"
      USING hnsw (embedding vector_cosine_ops)
      WITH (m = ${m}, ef_construction = ${efConstruction});
    `);
    const indexDuration = (performance.now() - startIndex) / 1000;
    console.log(`  -> HNSW index built in ${indexDuration.toFixed(2)}s`);

    const indexSizeRes = await prisma.$queryRawUnsafe(`
      SELECT pg_size_pretty(pg_relation_size('idx_${tableName}_hnsw')) as index_size;
    `);
    const indexSize = indexSizeRes[0]?.index_size || "unknown";
    console.log(`  -> HNSW index storage size: ${indexSize}`);

    // 6. Query execution with EXPLAIN ANALYZE
    console.log(`[Stage 5/6] Executing HNSW query plan with EXPLAIN (ANALYZE, BUFFERS, COSTS) (ef_search=${efSearch})...`);
    await prisma.$executeRawUnsafe(`SET hnsw.ef_search = ${efSearch};`);

    const queryVec = generateSyntheticUnitVector("thermodynamics heat entropy", 1536);
    const queryLiteral = `[${queryVec.join(",")}]`;

    const explainRes = await prisma.$queryRawUnsafe(`
      EXPLAIN (ANALYZE, BUFFERS)
      SELECT id, content, 1 - (embedding <=> '${queryLiteral}'::vector) as similarity
      FROM "${tableName}"
      ORDER BY embedding <=> '${queryLiteral}'::vector
      LIMIT 10;
    `);

    console.log("  -> Query Plan Output:");
    for (const row of explainRes) {
      console.log(`     ${row["QUERY PLAN"]}`);
    }

    // 7. Measure Exact vs Approximate Recall
    console.log("[Stage 6/6] Measuring Exact vs HNSW Approximate Recall@10...");
    // Ground truth via sequential scan (force index off)
    await prisma.$executeRawUnsafe(`SET enable_indexscan = off;`);
    const startExact = performance.now();
    const exactRes = await prisma.$queryRawUnsafe(`
      SELECT id FROM "${tableName}"
      ORDER BY embedding <=> '${queryLiteral}'::vector
      LIMIT 10;
    `);
    const exactDurationMs = performance.now() - startExact;
    const exactIds = new Set(exactRes.map((r) => r.id));

    // Approximate scan via HNSW (force index on)
    await prisma.$executeRawUnsafe(`SET enable_indexscan = on;`);
    const startHnsw = performance.now();
    const hnswRes = await prisma.$queryRawUnsafe(`
      SELECT id FROM "${tableName}"
      ORDER BY embedding <=> '${queryLiteral}'::vector
      LIMIT 10;
    `);
    const hnswDurationMs = performance.now() - startHnsw;
    const hnswIds = hnswRes.map((r) => r.id);

    let matchingCount = 0;
    for (const id of hnswIds) {
      if (exactIds.has(id)) matchingCount++;
    }
    const recallAt10 = (matchingCount / 10) * 100;
    console.log(`  -> Sequential Scan Latency: ${exactDurationMs.toFixed(2)} ms`);
    console.log(`  -> HNSW Index Scan Latency: ${hnswDurationMs.toFixed(2)} ms`);
    console.log(`  -> Approximate Recall@10:    ${recallAt10.toFixed(1)}% (${matchingCount} / 10 matching top items)`);

    return {
      status: "SUCCESS",
      benchmarkType: "LIVE_PGVECTOR_HNSW",
      recordCount: targetRecordCount,
      insertThroughputVecPerSec: insertThroughput,
      insertDurationSec: insertDuration,
      indexDurationSec: indexDuration,
      tableSize: initialTableSize,
      indexSize,
      hnswParameters: { m, efConstruction, efSearch },
      sequentialScanLatencyMs: exactDurationMs,
      hnswScanLatencyMs: hnswDurationMs,
      speedupFactor: exactDurationMs / Math.max(hnswDurationMs, 0.01),
      recallAt10Percent: recallAt10,
    };
  } catch (err) {
    console.error("Benchmark failed with error:", err);
    throw err;
  } finally {
    try {
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${tableName}";`);
      await prisma.$disconnect();
    } catch {}
  }
}

const currentFilePath = fileURLToPath(import.meta.url);
const executedFilePath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (executedFilePath && currentFilePath === executedFilePath) {
  const args = process.argv.slice(2);
  const recordsIdx = args.indexOf("--records");
  const recordCount = recordsIdx !== -1 && args[recordsIdx + 1] ? Number(args[recordsIdx + 1]) : DEFAULT_TEST_RECORD_COUNT;

  runPgvectorScaleBenchmark({ recordCount })
    .then((res) => {
      console.log("\nBenchmark Summary Result:", res);
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
