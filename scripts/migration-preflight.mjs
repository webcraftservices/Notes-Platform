#!/usr/bin/env node
/**
 * Migration Execution Preflight Validator (Migrations 12–14 & Direct Neon Readiness).
 *
 * Performs deterministic offline preflight checks by default (never mutates any DB):
 *   1. Validates `DIRECT_URL` / `DATABASE_URL` separation, directness (non-pooler),
 *      and same-target consistency with zero secret exposure.
 *   2. Runs `prisma validate` offline to confirm schema validity without requiring `DIRECT_URL`
 *      at build/runtime.
 *   3. Audits migration inventory, pending-migration risk metadata (including non-idempotent
 *      `CREATE TABLE "OrphanStorageCleanup"` in Migration 14), and LIM-09 concurrent index parity.
 *
 * Optional `--live` executes strictly READ-ONLY `SELECT` checks via the resolved direct URL
 * (fails closed if `DIRECT_URL` is missing when `DATABASE_URL` is pooled).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  formatSanitizedConnectionReport,
  loadEnvWithLocalDotenv,
  resolveMigrationDatabaseConnection,
} from "./migration-connection.mjs";
import {
  CONCURRENT_INDEX_MANIFEST,
  verifyMigrationIndexIdempotency,
} from "./prepare-concurrent-indexes.mjs";

export const PENDING_MIGRATION_METADATA = [
  {
    id: "20261112223000_phase14_google_drive_sync_and_slides",
    order: 12,
    summary: "ConnectedAccount watch/sync columns + Note.externalRef JSONB + 2 post-column indexes",
    idempotentDdl: true,
    createsNewTable: false,
    postColumnIndexes: ["ConnectedAccount_watchChannelId_key", "ConnectedAccount_watchExpiresAt_idx"],
    preMigrateIndexes: [],
  },
  {
    id: "20261113210000_phase15_durable_jobs_and_billing",
    order: 13,
    summary:
      "ProcessingJob retry/worker columns + Subscription Stripe columns + BillingWebhookEvent table + 2 pre-migrate + 1 post-column + 3 inline table indexes",
    idempotentDdl: true,
    createsNewTable: true,
    postColumnIndexes: ["Subscription_externalSubscriptionId_key"],
    preMigrateIndexes: ["ProcessingJob_status_createdAt_idx", "Subscription_externalCustomerId_idx"],
  },
  {
    id: "20261117233000_phase2_durable_storage_cleanup",
    order: 14,
    summary:
      "Durable OrphanStorageCleanup table + unique storageKey index + 3 scheduling/lookup indexes (non-IF NOT EXISTS; execute once via prisma migrate deploy)",
    idempotentDdl: false,
    createsNewTable: true,
    postColumnIndexes: [],
    preMigrateIndexes: [],
  },
];

export function runMigrationPreflightOffline(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? loadEnvWithLocalDotenv(cwd, process.env);
  const skipPrismaValidate = Boolean(options.skipPrismaValidate);

  const connection = resolveMigrationDatabaseConnection(env);
  const migrationsDir = path.resolve(cwd, "prisma/migrations");
  const migrationDirs = fs.existsSync(migrationsDir)
    ? fs
        .readdirSync(migrationsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
    : [];

  const indexParity = verifyMigrationIndexIdempotency(migrationsDir);
  const pendingIds = new Set(PENDING_MIGRATION_METADATA.map((m) => m.id));
  const missingExpectedPendingDirs = PENDING_MIGRATION_METADATA.filter(
    (m) => !migrationDirs.includes(m.id)
  ).map((m) => m.id);

  let schemaValid = null;
  let schemaValidateError = null;
  if (!skipPrismaValidate) {
    try {
      const prismaBin = path.resolve(cwd, "node_modules/prisma/build/index.js");
      execFileSync(process.execPath, [prismaBin, "validate"], {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      schemaValid = true;
    } catch (err) {
      schemaValid = false;
      schemaValidateError = err instanceof Error ? err.message : String(err);
    }
  }

  const pendingConcurrentIndexes = CONCURRENT_INDEX_MANIFEST.filter((idx) =>
    pendingIds.has(idx.migration)
  ).map((idx) => ({
    name: idx.name,
    migration: idx.migration,
    table: idx.table,
    phase: idx.phase,
    unique: idx.unique,
  }));

  const readyToMigrate =
    connection.ok &&
    (schemaValid === null || schemaValid === true) &&
    indexParity.valid &&
    missingExpectedPendingDirs.length === 0;

  return {
    readyToMigrate,
    connection: {
      ok: connection.ok,
      effectiveSource: connection.effectiveSource,
      hasExplicitDirectUrl: connection.hasExplicitDirectUrl,
      target: connection.target,
      runtimeTarget: connection.runtimeTarget,
      directTarget: connection.directTarget,
      errors: connection.errors,
      warnings: connection.warnings,
    },
    schemaValid,
    schemaValidateError,
    totalMigrationDirectories: migrationDirs.length,
    migrationDirs,
    missingExpectedPendingDirs,
    indexParity,
    pendingMigrationsMetadata: PENDING_MIGRATION_METADATA,
    pendingConcurrentIndexes,
    _effectiveDirectUrl: connection.effectiveUrl,
  };
}

async function runReadOnlyLiveProbe(directUrl) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({
    datasources: { db: { url: directUrl } },
  });
  try {
    const dbMeta = await prisma.$queryRawUnsafe(
      `SELECT current_database() AS database_name, current_schema() AS schema_name, current_setting('server_version') AS server_version`
    );
    const extensions = await prisma.$queryRawUnsafe(
      `SELECT extname, extversion FROM pg_extension WHERE extname IN ('plpgsql', 'vector') ORDER BY extname`
    );
    const applied = await prisma.$queryRawUnsafe(
      `SELECT migration_name, finished_at, rolled_back_at, applied_steps_count FROM "_prisma_migrations" ORDER BY started_at`
    );
    const tables = await prisma.$queryRawUnsafe(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename IN ('ConnectedAccount','Note','ProcessingJob','Subscription','BillingWebhookEvent','OrphanStorageCleanup','MaterialChunk','NoteChunk') ORDER BY tablename`
    );
    const invalidIndexes = await prisma.$queryRawUnsafe(
      `SELECT c.relname AS index_name, t.relname AS table_name, i.indisvalid AS is_valid, i.indisready AS is_ready FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND (i.indisvalid = false OR i.indisready = false) ORDER BY c.relname`
    );
    const appliedNames = new Set(applied.map((r) => r.migration_name));
    return {
      ok: true,
      dbMeta: dbMeta[0] ?? null,
      extensions,
      appliedCount: applied.length,
      failedOrRolledBack: applied.filter((r) => !r.finished_at || r.rolled_back_at),
      appliedNames: [...appliedNames],
      presentKeyTables: tables.map((r) => r.tablename),
      invalidIndexes,
    };
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const jsonMode = args.has("--json");
  const liveMode = args.has("--live");

  const offline = runMigrationPreflightOffline();
  const { _effectiveDirectUrl, ...publicReport } = offline;

  let liveProbe = null;
  if (liveMode) {
    if (!offline.connection.ok || !_effectiveDirectUrl) {
      liveProbe = {
        ok: false,
        error: "Cannot run --live read-only probe because direct connection validation failed.",
      };
    } else {
      liveProbe = await runReadOnlyLiveProbe(_effectiveDirectUrl);
    }
  }

  const finalResult = {
    ...publicReport,
    ...(liveProbe ? { liveProbe } : {}),
  };

  if (jsonMode) {
    console.log(JSON.stringify(finalResult, null, 2));
  } else {
    console.log("=== Zenote Migration Preflight Report (Read-Only, Sanitized) ===");
    console.log(
      formatSanitizedConnectionReport({
        ok: offline.connection.ok,
        effectiveSource: offline.connection.effectiveSource,
        target: offline.connection.target,
        runtimeTarget: offline.connection.runtimeTarget,
        directTarget: offline.connection.directTarget,
        errors: offline.connection.errors,
        warnings: offline.connection.warnings,
      })
    );
    console.log(`Prisma schema valid : ${offline.schemaValid}`);
    console.log(`Migration dirs      : ${offline.totalMigrationDirectories}`);
    console.log(
      `Concurrent indexes  : ${offline.indexParity.valid ? "VALID" : "INVALID"} (${offline.indexParity.checkedCount} total manifest, ${offline.pendingConcurrentIndexes.length} in Migrations 12-14)`
    );
    console.log(`Preflight verdict   : ${offline.readyToMigrate ? "READY" : "BLOCKED"}`);
    if (liveProbe) {
      console.log("Live read-only DB   :", JSON.stringify(liveProbe));
    }
  }

  const liveFailed = Boolean(liveProbe && !liveProbe.ok);
  process.exit(offline.readyToMigrate && !liveFailed ? 0 : 1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error("[migration-preflight] Unexpected error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
