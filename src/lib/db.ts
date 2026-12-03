import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/**
 * Resolves the runtime Prisma datasource URL while preserving existing `DATABASE_URL`
 * settings (`pgbouncer=true`, `sslmode=require`, etc.). Applies optional explicit
 * timeout/pool overrides (`PRISMA_CONNECT_TIMEOUT_SECONDS`, `PRISMA_POOL_TIMEOUT_SECONDS`,
 * `PRISMA_CONNECTION_LIMIT`) only when not already present in `DATABASE_URL`.
 */
export function resolveRuntimeDatabaseUrl(
  rawUrl: string | undefined = process.env.DATABASE_URL,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  const applyPositiveIntParam = (envKey: string, paramName: string) => {
    const rawVal = env[envKey]?.trim();
    if (!rawVal || parsed.searchParams.has(paramName)) return;
    const num = Number(rawVal);
    if (Number.isInteger(num) && num > 0) {
      parsed.searchParams.set(paramName, String(num));
    }
  };

  applyPositiveIntParam("PRISMA_CONNECT_TIMEOUT_SECONDS", "connect_timeout");
  applyPositiveIntParam("PRISMA_POOL_TIMEOUT_SECONDS", "pool_timeout");
  applyPositiveIntParam("PRISMA_CONNECTION_LIMIT", "connection_limit");

  return parsed.toString();
}

const runtimeDatasourceUrl = resolveRuntimeDatabaseUrl();

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    ...(runtimeDatasourceUrl ? { datasources: { db: { url: runtimeDatasourceUrl } } } : {}),
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = db;
}

/**
 * Lightweight bounded connectivity probe (`SELECT 1`) used during startup
 * sequencing so cold database states fail fast without launching concurrent storms.
 */
export async function checkDatabaseConnectivity(timeoutMs: number = 3_000): Promise<boolean> {
  if (typeof (db as { $queryRaw?: unknown })?.$queryRaw !== "function") {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DB connectivity check timed out")), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
