#!/usr/bin/env node
/**
 * Safe Direct-Connection Wrapper for Prisma Migration Commands.
 *
 * Because `prisma/schema.prisma` intentionally preserves `url = env("DATABASE_URL")`
 * without a mandatory `directUrl = env("DIRECT_URL")` in Prisma 5.22.0 (so `prisma validate`,
 * local Compose `migrate`, and existing CI/build steps remain unbroken when `DIRECT_URL` is
 * absent), this wrapper resolves `DIRECT_URL` (or `DIRECT_DATABASE_URL`) cleanly at migration
 * invocation time, enforces direct non-pooler + same-database invariants, and injects the
 * resolved direct URL as `DATABASE_URL` in the child Prisma CLI process only.
 *
 * Usage:
 *   node scripts/prisma-direct.mjs [--dry-run] <prisma subcommand args...>
 *   node scripts/prisma-direct.mjs --dry-run migrate deploy
 */

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  formatSanitizedConnectionReport,
  loadEnvWithLocalDotenv,
  resolveMigrationDatabaseConnection,
} from "./migration-connection.mjs";

const ALLOWED_DIRECT_COMMANDS = new Set(["migrate", "db"]);

export function runPrismaDirect(argv = process.argv.slice(2), env = null, cwd = process.cwd()) {
  const dryRun = argv.includes("--dry-run");
  const prismaArgs = argv.filter((arg) => arg !== "--dry-run");

  if (prismaArgs.length === 0) {
    console.error("Usage: node scripts/prisma-direct.mjs [--dry-run] <prisma args...>");
    return 1;
  }

  const effectiveEnv = env ?? loadEnvWithLocalDotenv(cwd, process.env);
  const resolution = resolveMigrationDatabaseConnection(effectiveEnv);

  console.log("[prisma-direct] Connection resolution (sanitized):");
  console.log(formatSanitizedConnectionReport(resolution));

  if (!resolution.ok || !resolution.effectiveUrl) {
    console.error(
      "\n[prisma-direct] ABORTED: Refusing to execute Prisma DDL/migration command without a verified direct PostgreSQL connection."
    );
    return 1;
  }

  const topCommand = prismaArgs[0];
  if (!ALLOWED_DIRECT_COMMANDS.has(topCommand)) {
    console.warn(`[prisma-direct] Note: running non-migration Prisma subcommand '${topCommand}'.`);
  }

  if (dryRun) {
    console.log(`\n[prisma-direct] DRY-RUN ONLY — would execute: prisma ${prismaArgs.join(" ")}`);
    return 0;
  }

  const prismaCliPath = path.resolve(cwd, "node_modules/prisma/build/index.js");
  const childResult = spawnSync(process.execPath, [prismaCliPath, ...prismaArgs], {
    cwd,
    env: {
      ...effectiveEnv,
      DATABASE_URL: resolution.effectiveUrl,
    },
    stdio: "inherit",
  });

  if (childResult.error) {
    console.error("[prisma-direct] Failed to spawn Prisma CLI:", childResult.error.message);
    return 1;
  }
  return typeof childResult.status === "number" ? childResult.status : 1;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  process.exit(runPrismaDirect());
}
