import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  compareDatabaseTargets,
  formatSanitizedConnectionReport,
  inspectPostgresUrl,
  maskDatabaseHostname,
  resolveMigrationDatabaseConnection,
} from "../../../../scripts/migration-connection.mjs";
// @ts-expect-error -- .mjs operational helper module
import { runPrismaDirect } from "../../../../scripts/prisma-direct.mjs";
// @ts-expect-error -- .mjs operational helper module
import { runMigrationPreflightOffline } from "../../../../scripts/migration-preflight.mjs";
// @ts-expect-error -- .mjs operational helper module
import * as lim09 from "../../../../scripts/prepare-concurrent-indexes.mjs";

const POOLED_NEON =
  "postgresql://neondb_owner:TopSecretToken99@ep-crimson-shadow-azxdifls-pooler.c-3.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&pgbouncer=true";
const DIRECT_NEON =
  "postgresql://neondb_owner:TopSecretToken99@ep-crimson-shadow-azxdifls.c-3.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";

describe("Direct Neon Connection Architecture & Migration Preflight", () => {
  it("inspects pooled vs direct Neon URLs and masks hostnames and secrets", () => {
    const pooled = inspectPostgresUrl(POOLED_NEON);
    const direct = inspectPostgresUrl(DIRECT_NEON);

    expect(pooled.valid).toBe(true);
    expect(pooled.isNeonHost).toBe(true);
    expect(pooled.isNeonPooler).toBe(true);
    expect(pooled.hasPgBouncerParam).toBe(true);
    expect(pooled.isPooled).toBe(true);
    expect(pooled.database).toBe("neondb");
    expect(pooled.maskedHost).toBe("ep-cri***-pooler (aws.neon.tech)");

    expect(direct.valid).toBe(true);
    expect(direct.isNeonHost).toBe(true);
    expect(direct.isNeonPooler).toBe(false);
    expect(direct.isPooled).toBe(false);
    expect(direct.maskedHost).toBe("ep-cri*** (aws.neon.tech)");
    expect(direct.hostFingerprint).toBe(pooled.hostFingerprint);

    expect(maskDatabaseHostname("localhost")).toBe("localhost");
    expect(JSON.stringify({ pooled, direct })).not.toContain("TopSecretToken99");
    expect(JSON.stringify({ pooled, direct })).not.toContain("neondb_owner");
    expect(JSON.stringify({ pooled, direct })).not.toContain("azxdifls");
  });

  it("verifies pooled + direct target parity and rejects cross-database or cross-endpoint mismatches", () => {
    const match = compareDatabaseTargets(POOLED_NEON, DIRECT_NEON);
    expect(match.sameTarget).toBe(true);
    expect(match.reasons).toEqual([]);

    const dbMismatch = compareDatabaseTargets(
      POOLED_NEON,
      "postgresql://neondb_owner:TopSecretToken99@ep-crimson-shadow-azxdifls.c-3.ap-southeast-1.aws.neon.tech/zenote_staging?sslmode=require"
    );
    expect(dbMismatch.sameTarget).toBe(false);
    expect(dbMismatch.reasons.some((r) => r.includes("Database name mismatch"))).toBe(true);

    const hostMismatch = compareDatabaseTargets(
      POOLED_NEON,
      "postgresql://neondb_owner:TopSecretToken99@ep-different-host-123456.c-3.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
    );
    expect(hostMismatch.sameTarget).toBe(false);
    expect(hostMismatch.reasons.some((r) => r.includes("Host mismatch"))).toBe(true);
  });

  it("fails closed in resolveMigrationDatabaseConnection when pooled without DIRECT_URL, and succeeds cleanly when matching DIRECT_URL or non-pooled local Postgres is present", () => {
    const blocked = resolveMigrationDatabaseConnection({ DATABASE_URL: POOLED_NEON });
    expect(blocked.ok).toBe(false);
    expect(blocked.effectiveUrl).toBeNull();
    expect(blocked.errors.some((e) => e.includes("DIRECT_URL"))).toBe(true);

    const reportBlocked = formatSanitizedConnectionReport(blocked);
    expect(reportBlocked).toContain("BLOCKED");
    expect(reportBlocked).not.toContain("TopSecretToken99");
    expect(reportBlocked).not.toContain("azxdifls");

    const allowedDirect = resolveMigrationDatabaseConnection({
      DATABASE_URL: POOLED_NEON,
      DIRECT_URL: DIRECT_NEON,
    });
    expect(allowedDirect.ok).toBe(true);
    expect(allowedDirect.effectiveSource).toBe("DIRECT_URL");
    expect(allowedDirect.effectiveUrl).toBe(DIRECT_NEON);
    expect(allowedDirect.warnings.some((w) => w.includes("neondb"))).toBe(true);

    const localCompose = resolveMigrationDatabaseConnection({
      DATABASE_URL: "postgresql://zenote:zenote_local_pw@postgres:5432/zenote_local?schema=public",
    });
    expect(localCompose.ok).toBe(true);
    expect(localCompose.effectiveSource).toBe("DATABASE_URL (non-pooled)");
    expect(localCompose.warnings).toEqual([]);
  });

  it("blocks prisma-direct --dry-run on pooled Neon without DIRECT_URL and allows it when valid DIRECT_URL matches", () => {
    const exitBlocked = runPrismaDirect(["--dry-run", "migrate", "deploy"], {
      DATABASE_URL: POOLED_NEON,
    });
    expect(exitBlocked).toBe(1);

    const exitOk = runPrismaDirect(["--dry-run", "migrate", "deploy"], {
      DATABASE_URL: POOLED_NEON,
      DIRECT_URL: DIRECT_NEON,
    });
    expect(exitOk).toBe(0);
  });

  it("runs offline migration preflight inventory for Migrations 12-14 without requiring DIRECT_URL for schema validation", () => {
    const preflightWithDirect = runMigrationPreflightOffline({
      env: { DATABASE_URL: POOLED_NEON, DIRECT_URL: DIRECT_NEON },
    });
    expect(preflightWithDirect.readyToMigrate).toBe(true);
    expect(preflightWithDirect.schemaValid).toBe(true);
    expect(preflightWithDirect.totalMigrationDirectories).toBeGreaterThanOrEqual(14);
    expect(preflightWithDirect.missingExpectedPendingDirs).toEqual([]);
    expect(preflightWithDirect.indexParity.valid).toBe(true);
    expect(preflightWithDirect.pendingConcurrentIndexes).toHaveLength(5);

    const mig14 = preflightWithDirect.pendingMigrationsMetadata.find(
      (m: { order: number }) => m.order === 14
    );
    expect(mig14?.idempotentDdl).toBe(false);

    // Offline schema validation works even when DIRECT_URL is absent (no P1012 regression)
    const preflightWithoutDirect = runMigrationPreflightOffline({
      env: { DATABASE_URL: POOLED_NEON },
    });
    expect(preflightWithoutDirect.schemaValid).toBe(true);
    expect(preflightWithoutDirect.connection.ok).toBe(false);
    expect(preflightWithoutDirect.readyToMigrate).toBe(false);
  });

  it("filters prepare-concurrent-indexes.mjs by --migrations and builds schema-wide invalid index SQL", () => {
    const filteredPre = lim09.buildPreMigrationConcurrentSql({
      migrations: "20261113210000_phase15_durable_jobs_and_billing",
    });
    expect(filteredPre).toContain("ProcessingJob_status_createdAt_idx");
    expect(filteredPre).toContain("Subscription_externalCustomerId_idx");
    expect(filteredPre).not.toContain("idx_material_chunk_embedding_hnsw");

    const allInvalidSql = lim09.buildAllSchemaInvalidIndexesCheckSql();
    expect(allInvalidSql).toContain("i.indisvalid = false OR i.indisready = false");
    expect(allInvalidSql).not.toContain("AND c.relname IN");

    const cliOut = execFileSync(
      process.execPath,
      [
        path.resolve(process.cwd(), "scripts/prepare-concurrent-indexes.mjs"),
        "--post-column-only",
        "--migrations",
        "20261112223000_phase14_google_drive_sync_and_slides",
      ],
      { cwd: process.cwd(), encoding: "utf8" }
    );
    expect(cliOut).toContain("ConnectedAccount_watchChannelId_key");
    expect(cliOut).toContain("ConnectedAccount_watchExpiresAt_idx");
    expect(cliOut).not.toContain("FlashcardReview_userId_dueAt_idx");

    // Verify Prisma schema still validates cleanly in an environment with ZERO DIRECT_URL
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zenote-prisma-env-"));
    try {
      const envNoDirect: Record<string, string | undefined> = {
        ...process.env,
        DATABASE_URL: POOLED_NEON,
      };
      delete envNoDirect.DIRECT_URL;
      delete envNoDirect.DIRECT_DATABASE_URL;
      const valOut = execFileSync(
        process.execPath,
        [path.resolve(process.cwd(), "node_modules/prisma/build/index.js"), "validate"],
        { cwd: process.cwd(), env: envNoDirect as NodeJS.ProcessEnv, encoding: "utf8" }
      );
      expect(valOut).toContain("is valid");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
