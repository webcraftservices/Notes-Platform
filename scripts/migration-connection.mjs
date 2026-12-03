/**
 * Sanitized PostgreSQL direct vs. pooled connection resolver for Prisma migrations,
 * concurrent index preparation, and strict deployment configuration validation.
 *
 * Security invariants:
 *   - NEVER returns or formats raw connection URLs, usernames, passwords, tokens,
 *     or query-string secrets in any diagnostic or validation output.
 *   - Distinguishes pooled PgBouncer runtime URLs (`DATABASE_URL`, e.g. Neon `-pooler`
 *     with `pgbouncer=true`) from non-pooled direct PostgreSQL URLs (`DIRECT_URL` /
 *     `DIRECT_DATABASE_URL`) required for Prisma advisory locks and
 *     `CREATE INDEX CONCURRENTLY`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOCAL_OR_CONTAINER_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
  "postgres",
  "db",
  "test-postgres",
]);

/**
 * Masks cloud hostnames while keeping non-secret domain suffix & pooler status clear.
 */
export function maskDatabaseHostname(hostname) {
  const lower = String(hostname || "").trim().toLowerCase();
  if (!lower) return "unknown";
  if (LOCAL_OR_CONTAINER_HOSTS.has(lower)) {
    return lower;
  }

  const labels = lower.split(".").filter(Boolean);
  if (labels.length <= 2) {
    const head = labels[0].slice(0, 4);
    return `${head}***${labels[1] ? `.${labels[1]}` : ""}`;
  }

  const first = labels[0];
  const prefix = first.slice(0, Math.min(6, first.length));
  const poolerTag = first.includes("-pooler") ? "-pooler" : "";
  const suffixCount = lower.endsWith(".aws.neon.tech") ? 3 : 2;
  const domainSuffix = labels.slice(-suffixCount).join(".");
  return `${prefix}***${poolerTag} (${domainSuffix})`;
}

/**
 * Extracts sanitized connection metadata from a PostgreSQL URL string without
 * retaining credentials or raw URL substrings.
 */
export function inspectPostgresUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return {
      present: false,
      valid: false,
      error: "Connection URL is empty or unset.",
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      present: true,
      valid: false,
      error: "Connection URL is not a valid URL.",
    };
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return {
      present: true,
      valid: false,
      error: "Connection URL must use the postgres:// or postgresql:// protocol.",
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return {
      present: true,
      valid: false,
      error: "Connection URL is missing a hostname.",
    };
  }

  const port = parsed.port || "5432";
  const database = parsed.pathname.replace(/^\/+|\/+$/g, "") || "";
  const schema = parsed.searchParams.get("schema") || "public";
  const sslMode = parsed.searchParams.get("sslmode");
  const isLocalhost = LOCAL_OR_CONTAINER_HOSTS.has(hostname);
  const isNeonHost = hostname.endsWith(".neon.tech");
  const isNeonPooler = isNeonHost && hostname.includes("-pooler.");
  const hasPgBouncerParam = parsed.searchParams.get("pgbouncer") === "true";
  const isPooled = isNeonPooler || hasPgBouncerParam;

  const labels = hostname.split(".");
  const canonicalHostBase =
    isNeonHost && labels[0]?.endsWith("-pooler")
      ? [labels[0].slice(0, -"-pooler".length), ...labels.slice(1)].join(".")
      : hostname;
  const hostFingerprint = crypto
    .createHash("sha256")
    .update(canonicalHostBase)
    .digest("hex")
    .slice(0, 16);

  return {
    present: true,
    valid: true,
    maskedHost: maskDatabaseHostname(hostname),
    port,
    database: database || "(default)",
    schema,
    sslMode,
    isLocalhost,
    isNeonHost,
    isNeonPooler,
    hasPgBouncerParam,
    isPooled,
    hostFingerprint,
    isSharedDefaultDb: database.toLowerCase() === "neondb",
  };
}

/**
 * Verifies whether a pooled runtime URL and a direct migration URL refer to the
 * same logical PostgreSQL database (matching canonical host fingerprint, port,
 * database, and schema while ignoring Neon `-pooler` suffix and `pgbouncer` flag).
 */
export function compareDatabaseTargets(runtimeRawUrl, directRawUrl) {
  const runtime = inspectPostgresUrl(runtimeRawUrl);
  const direct = inspectPostgresUrl(directRawUrl);
  const reasons = [];

  if (!runtime.valid || !direct.valid) {
    return {
      sameTarget: false,
      reasons: [
        ...(runtime.valid ? [] : [`DATABASE_URL invalid: ${runtime.error}`]),
        ...(direct.valid ? [] : [`DIRECT_URL invalid: ${direct.error}`]),
      ],
      runtime,
      direct,
    };
  }

  if (runtime.hostFingerprint !== direct.hostFingerprint) {
    reasons.push(
      `Host mismatch between runtime (${runtime.maskedHost}) and direct (${direct.maskedHost}) connections.`
    );
  }
  if (runtime.port !== direct.port) {
    reasons.push(`Port mismatch between runtime (${runtime.port}) and direct (${direct.port}).`);
  }
  if (runtime.database !== direct.database) {
    reasons.push(
      `Database name mismatch between runtime (${runtime.database}) and direct (${direct.database}).`
    );
  }
  if (runtime.schema !== direct.schema) {
    reasons.push(
      `Schema mismatch between runtime (${runtime.schema}) and direct (${direct.schema}).`
    );
  }

  return {
    sameTarget: reasons.length === 0,
    reasons,
    runtime,
    direct,
  };
}

/**
 * Resolves the safe PostgreSQL connection to use for Prisma DDL migrations and
 * out-of-band concurrent index execution without exposing secrets.
 */
export function resolveMigrationDatabaseConnection(
  env = process.env,
  options = {}
) {
  const allowLocalDirectFallback = options.allowDirectFallback ?? true;
  const errors = [];
  const warnings = [];

  const rawDatabaseUrl = env.DATABASE_URL?.trim() || "";
  const rawDirectUrl = env.DIRECT_URL?.trim() || "";
  const rawLegacyDirectUrl = env.DIRECT_DATABASE_URL?.trim() || "";

  const chosenDirectKey = rawDirectUrl
    ? "DIRECT_URL"
    : rawLegacyDirectUrl
      ? "DIRECT_DATABASE_URL"
      : null;
  const chosenDirectRaw = rawDirectUrl || rawLegacyDirectUrl || "";

  const runtimeMeta = rawDatabaseUrl ? inspectPostgresUrl(rawDatabaseUrl) : inspectPostgresUrl("");
  const directMeta = chosenDirectRaw ? inspectPostgresUrl(chosenDirectRaw) : inspectPostgresUrl("");

  if (rawDirectUrl && rawLegacyDirectUrl && rawDirectUrl !== rawLegacyDirectUrl) {
    const bothMatch = compareDatabaseTargets(rawDirectUrl, rawLegacyDirectUrl);
    if (!bothMatch.sameTarget) {
      errors.push(
        "DIRECT_URL and DIRECT_DATABASE_URL are both set and point to different database targets."
      );
    }
  }

  let effectiveSource = null;
  let effectiveUrl = null;
  let effectiveMeta = null;

  if (chosenDirectKey) {
    if (!directMeta.valid) {
      errors.push(`${chosenDirectKey} is invalid: ${directMeta.error}`);
    } else if (directMeta.isPooled) {
      errors.push(
        `${chosenDirectKey} targets a pooled PgBouncer endpoint (${directMeta.maskedHost}); DDL migrations and CREATE INDEX CONCURRENTLY require a non-pooled direct Neon/PostgreSQL URL.`
      );
    } else {
      effectiveSource = chosenDirectKey;
      effectiveUrl = chosenDirectRaw;
      effectiveMeta = directMeta;

      if (rawDatabaseUrl) {
        const cmp = compareDatabaseTargets(rawDatabaseUrl, chosenDirectRaw);
        if (!cmp.sameTarget) {
          errors.push(
            `${chosenDirectKey} and DATABASE_URL point to different databases: ${cmp.reasons.join(" ")}`
          );
        }
      }
    }
  } else if (rawDatabaseUrl) {
    if (!runtimeMeta.valid) {
      errors.push(`DATABASE_URL is invalid: ${runtimeMeta.error}`);
    } else if (runtimeMeta.isPooled) {
      errors.push(
        `DATABASE_URL uses a pooled endpoint (${runtimeMeta.maskedHost}:${runtimeMeta.port}/${runtimeMeta.database}) and neither DIRECT_URL nor DIRECT_DATABASE_URL is configured.`
      );
    } else if (!allowLocalDirectFallback) {
      errors.push("Explicit DIRECT_URL is required by policy.");
    } else {
      effectiveSource = "DATABASE_URL (non-pooled)";
      effectiveUrl = rawDatabaseUrl;
      effectiveMeta = runtimeMeta;
      if (runtimeMeta.isNeonHost) {
        warnings.push(
          "DATABASE_URL targets Neon directly without a separate pooled runtime URL; set pooled DATABASE_URL + non-pooled DIRECT_URL in production."
        );
      }
    }
  } else {
    errors.push(
      "No PostgreSQL connection configured for migration (set DIRECT_URL or a non-pooled DATABASE_URL)."
    );
  }

  if (effectiveMeta?.valid) {
    if (!effectiveMeta.isLocalhost && (!effectiveMeta.sslMode || effectiveMeta.sslMode === "disable" || effectiveMeta.sslMode === "allow")) {
      warnings.push(
        `${effectiveSource} does not enforce sslmode=require or verify-full.`
      );
    }
    if (effectiveMeta.isSharedDefaultDb) {
      warnings.push(
        `Target database name is '${effectiveMeta.database}' (shared Neon default database) — verify explicit operator authorization and Neon branch/PITR snapshot before any DDL.`
      );
    }
  }

  return {
    ok: errors.length === 0,
    effectiveSource,
    effectiveUrl: errors.length === 0 ? effectiveUrl : null,
    target: effectiveMeta,
    runtimeTarget: runtimeMeta,
    directTarget: directMeta,
    hasExplicitDirectUrl: Boolean(chosenDirectKey),
    errors,
    warnings,
  };
}

/**
 * Formats a sanitized multi-line diagnostic block for CLI output with zero secrets.
 */
export function formatSanitizedConnectionReport(resolution) {
  const lines = [];
  if (resolution.runtimeTarget?.present) {
    const rt = resolution.runtimeTarget;
    lines.push(
      `DATABASE_URL        : ${rt.valid ? `${rt.maskedHost}:${rt.port}/${rt.database} (schema=${rt.schema}, ${rt.isPooled ? "pooled" : "direct"}, sslmode=${rt.sslMode ?? "unset"})` : `invalid (${rt.error})`}`
    );
  } else {
    lines.push("DATABASE_URL        : unset");
  }

  if (resolution.directTarget?.present) {
    const dt = resolution.directTarget;
    lines.push(
      `DIRECT_URL          : ${dt.valid ? `${dt.maskedHost}:${dt.port}/${dt.database} (schema=${dt.schema}, ${dt.isPooled ? "pooled" : "direct"}, sslmode=${dt.sslMode ?? "unset"})` : `invalid (${dt.error})`}`
    );
  } else {
    lines.push("DIRECT_URL          : unset");
  }

  lines.push(
    `Migration target    : ${resolution.ok && resolution.target ? `${resolution.effectiveSource} -> ${resolution.target.maskedHost}:${resolution.target.port}/${resolution.target.database}` : "BLOCKED"}`
  );
  for (const warn of resolution.warnings) {
    lines.push(`WARNING             : ${warn}`);
  }
  for (const err of resolution.errors) {
    lines.push(`ERROR               : ${err}`);
  }
  return lines.join("\n");
}

/**
 * Parses `.env` / `.env.local` key-value pairs cleanly without logging or mutating globals.
 */
export function parseEnvFileContent(content) {
  const parsed = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

/**
 * Builds an env snapshot combining `baseEnv > .env.local > .env` without writing disk
 * or mutating `process.env`.
 */
export function loadEnvWithLocalDotenv(cwd = process.cwd(), baseEnv = process.env) {
  const merged = {};
  for (const fileName of [".env", ".env.local"]) {
    const fullPath = path.join(cwd, fileName);
    if (fs.existsSync(fullPath)) {
      const fileVars = parseEnvFileContent(fs.readFileSync(fullPath, "utf8"));
      Object.assign(merged, fileVars);
    }
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  return merged;
}
