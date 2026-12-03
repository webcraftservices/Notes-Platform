import { db } from "@/lib/db";

export type SchemaCapabilityKey =
  | "noteExternalRef"
  | "processingJobQueueColumns"
  | "connectedAccountWatchColumns"
  | "subscriptionBillingColumns"
  | "orphanStorageCleanupTable"
  | "billingWebhookEventTable";

export type SchemaCapabilities = Record<SchemaCapabilityKey, boolean>;

interface CapabilityCacheEntry {
  supported: boolean;
  expiresAt: number;
  consecutiveUnsupported: number;
}

export const SUPPORTED_CAPABILITY_TTL_MS = 15 * 60 * 1000;
export const UNSUPPORTED_CAPABILITY_INITIAL_TTL_MS = 60 * 1000;
export const UNSUPPORTED_CAPABILITY_MAX_TTL_MS = 10 * 60 * 1000;

const capabilityCache = new Map<SchemaCapabilityKey, CapabilityCacheEntry>();
let inFlightProbe: Promise<SchemaCapabilities | null> | null = null;

/**
 * Baseline Phase-11 column selection for `Note`.
 * Excludes Phase 14 `externalRef` so queries succeed safely on pre-Phase-14 schemas.
 */
export const NOTE_BASE_SELECT = {
  id: true,
  topicId: true,
  authorId: true,
  title: true,
  plainText: true,
  source: true,
  templateKind: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
} as const;

/**
 * Baseline Phase-11 column selection for `ProcessingJob`.
 * Excludes Phase 15 columns (`attempts`, `maxAttempts`, `workerId`, `queueJobId`, `updatedAt`).
 */
export const PROCESSING_JOB_BASE_SELECT = {
  id: true,
  userId: true,
  materialId: true,
  type: true,
  status: true,
  progress: true,
  error: true,
  metadata: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
} as const;

/**
 * Full Phase-15 column selection for `ProcessingJob`.
 */
export const PROCESSING_JOB_FULL_SELECT = {
  ...PROCESSING_JOB_BASE_SELECT,
  attempts: true,
  maxAttempts: true,
  workerId: true,
  queueJobId: true,
  updatedAt: true,
} as const;

/**
 * Baseline Phase-11 column selection for `ConnectedAccount`.
 * Excludes Phase 14 watch/sync columns (`watchChannelId`, `watchResourceId`, etc.).
 */
export const CONNECTED_ACCOUNT_BASE_SELECT = {
  id: true,
  userId: true,
  provider: true,
  externalId: true,
  accessToken: true,
  refreshToken: true,
  expiresAt: true,
  scopes: true,
  connectedAt: true,
  lastSyncedAt: true,
  revokedAt: true,
} as const;

/**
 * Baseline Phase-11 column selection for `Subscription`.
 * Excludes Phase 15 Stripe billing columns.
 */
export const SUBSCRIPTION_BASE_SELECT = {
  id: true,
  userId: true,
  plan: true,
  status: true,
  externalCustomerId: true,
  currentPeriodEnd: true,
  createdAt: true,
  updatedAt: true,
} as const;

function collectErrorMetadata(err: unknown): {
  codes: Set<string>;
  messages: string[];
  metaColumns: string[];
  metaTables: string[];
} {
  const codes = new Set<string>();
  const messages: string[] = [];
  const metaColumns: string[] = [];
  const metaTables: string[] = [];
  const visited = new Set<unknown>();

  let current: unknown = err;
  for (let depth = 0; depth < 6 && current && !visited.has(current); depth += 1) {
    visited.add(current);
    if (typeof current === "string") {
      messages.push(current);
      break;
    }
    if (typeof current !== "object") break;

    const rec = current as Record<string, unknown>;
    if (typeof rec.code === "string" && rec.code.trim()) {
      codes.add(rec.code.trim().toUpperCase());
    }
    if (typeof rec.sqlState === "string" && rec.sqlState.trim()) {
      codes.add(rec.sqlState.trim().toUpperCase());
    }
    if (typeof rec.message === "string" && rec.message.trim()) {
      messages.push(rec.message);
    }

    const meta = rec.meta;
    if (meta && typeof meta === "object") {
      const m = meta as Record<string, unknown>;
      if (typeof m.code === "string" && m.code.trim()) {
        codes.add(m.code.trim().toUpperCase());
      }
      if (typeof m.message === "string" && m.message.trim()) {
        messages.push(m.message);
      }
      if (typeof m.column === "string" && m.column.trim()) {
        metaColumns.push(m.column.trim());
      }
      if (typeof m.table === "string" && m.table.trim()) {
        metaTables.push(m.table.trim());
      }
      if (typeof m.modelName === "string" && m.modelName.trim()) {
        metaTables.push(m.modelName.trim());
      }
    }

    current = rec.cause ?? rec.driverAdapterError;
  }

  return { codes, messages, metaColumns, metaTables };
}

const TRANSIENT_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "40001",
  "40P01",
]);

/** True when an error reflects DB connectivity/pool/lock contention rather than missing schema. */
export function isTransientDatabaseError(err: unknown): boolean {
  const { codes, messages } = collectErrorMetadata(err);
  for (const code of codes) {
    if (TRANSIENT_CODES.has(code)) return true;
  }
  const combined = messages.join(" ");
  return /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|Connection terminated|Can't reach database server|Timed out fetching a new connection)\b/i.test(
    combined
  );
}

/** True for PostgreSQL 25P02 ("current transaction is aborted, commands ignored until end of transaction block"). */
export function isTransactionAbortedError(err: unknown): boolean {
  const { codes, messages } = collectErrorMetadata(err);
  if (codes.has("25P02")) return true;
  return /current transaction is aborted,\s*commands ignored until end of transaction block/i.test(
    messages.join(" ")
  );
}

/**
 * True ONLY when PostgreSQL/Prisma explicitly reports a missing column (`42703` or `P2022`).
 * Never matches transient DB errors or `25P02` aborted-transaction secondary errors.
 */
export function isMissingSchemaColumnError(err: unknown, columnName?: string): boolean {
  if (isTransientDatabaseError(err) || isTransactionAbortedError(err)) {
    return false;
  }

  const { codes, messages, metaColumns } = collectErrorMetadata(err);
  const combined = messages.join(" ");
  const hasColumnCode = codes.has("42703") || codes.has("P2022");
  const hasColumnMessage =
    /column\s+(?:["'`]?[a-zA-Z0-9_.]+["'`]?\s+)?does\s+not\s+exist/i.test(combined) ||
    (codes.has("P2022") && /column/i.test(combined));

  if (!hasColumnCode && !hasColumnMessage) {
    return false;
  }

  if (!columnName) return true;

  const normalizedTarget = columnName.toLowerCase();
  if (metaColumns.some((c) => c.toLowerCase().includes(normalizedTarget))) {
    return true;
  }
  if (combined.toLowerCase().includes(normalizedTarget)) {
    return true;
  }

  // If Postgres returned P2022 / 42703 naming a *different* column explicitly, don't claim ours matched.
  const quotedColMatch = combined.match(/column\s+["'`]([^"'`]+)["'`]\s+does\s+not\s+exist/i);
  if (quotedColMatch && quotedColMatch[1]) {
    const reported = quotedColMatch[1].toLowerCase();
    return reported === normalizedTarget || reported.endsWith(`.${normalizedTarget}`);
  }

  // P2022 without an explicit other column name in meta/message
  return hasColumnCode;
}

/**
 * True ONLY when PostgreSQL/Prisma explicitly reports a missing table/relation (`42P01` or `P2021`).
 * Never matches transient DB errors or `25P02` aborted-transaction secondary errors.
 */
export function isMissingSchemaTableError(err: unknown, tableName?: string): boolean {
  if (isTransientDatabaseError(err) || isTransactionAbortedError(err)) {
    return false;
  }

  const { codes, messages, metaTables } = collectErrorMetadata(err);
  const combined = messages.join(" ");
  const hasTableCode = codes.has("42P01") || codes.has("P2021");
  const hasTableMessage =
    /(?:relation|table)\s+["'`]?[a-zA-Z0-9_.]+["'`]?\s+does\s+not\s+exist/i.test(combined) ||
    /The table\s+`[^`]+`\s+does not exist/i.test(combined);

  if (!hasTableCode && !hasTableMessage) {
    return false;
  }

  if (!tableName) return true;

  const normalizedTarget = tableName.toLowerCase();
  if (metaTables.some((t) => t.toLowerCase().includes(normalizedTarget))) {
    return true;
  }
  if (combined.toLowerCase().includes(normalizedTarget)) {
    return true;
  }

  const quotedTableMatch = combined.match(/(?:relation|table)\s+["'`]([^"'`]+)["'`]\s+does\s+not\s+exist/i);
  if (quotedTableMatch && quotedTableMatch[1]) {
    const reported = quotedTableMatch[1].toLowerCase();
    return reported === normalizedTarget || reported.endsWith(`.${normalizedTarget}`);
  }

  return hasTableCode;
}

export function getCachedSchemaCapability(key: SchemaCapabilityKey): boolean | null {
  const entry = capabilityCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    // Delete only expiry-check stale visibility while keeping consecutiveUnsupported
    // history via markSchemaCapability if re-probed.
    return null;
  }
  return entry.supported;
}

export function computeUnsupportedCapabilityTtlMs(consecutiveUnsupported: number): number {
  const exp = Math.max(0, consecutiveUnsupported - 1);
  return Math.min(UNSUPPORTED_CAPABILITY_MAX_TTL_MS, UNSUPPORTED_CAPABILITY_INITIAL_TTL_MS * 2 ** exp);
}

export function markSchemaCapability(key: SchemaCapabilityKey, supported: boolean): void {
  const prev = capabilityCache.get(key);
  if (supported) {
    capabilityCache.set(key, {
      supported: true,
      expiresAt: Date.now() + SUPPORTED_CAPABILITY_TTL_MS,
      consecutiveUnsupported: 0,
    });
    return;
  }
  const consecutiveUnsupported = (prev?.consecutiveUnsupported ?? 0) + 1;
  const ttl = computeUnsupportedCapabilityTtlMs(consecutiveUnsupported);
  capabilityCache.set(key, {
    supported: false,
    expiresAt: Date.now() + ttl,
    consecutiveUnsupported,
  });
}

export function resetSchemaCapabilitiesForTesting(): void {
  capabilityCache.clear();
  inFlightProbe = null;
}

export async function refreshSchemaCapabilities(
  client?: unknown
): Promise<SchemaCapabilities | null> {
  capabilityCache.clear();
  return probeSchemaCapabilities(client);
}

interface RawProbeRow {
  noteExternalRef?: unknown;
  processingJobAttempts?: unknown;
  processingJobUpdatedAt?: unknown;
  connectedAccountWatch?: unknown;
  subscriptionBilling?: unknown;
  orphanStorageCleanupTable?: unknown;
  billingWebhookEventTable?: unknown;
}

/**
 * Probes schema capabilities safely via PostgreSQL `information_schema` without
 * emitting failing SQL statements (`42703` / `42P01`) or aborting any transaction (`25P02`).
 *
 * Returns `null` (without throwing or mutating cache) when `$queryRaw` is a mocked test
 * double returning no rows or when running without a live SQL engine.
 * Throws or leaves cache untouched if PostgreSQL connectivity itself fails transiently.
 */
export async function probeSchemaCapabilities(client?: unknown): Promise<SchemaCapabilities | null> {
  const cachedAll = (
    [
      "noteExternalRef",
      "processingJobQueueColumns",
      "connectedAccountWatchColumns",
      "subscriptionBillingColumns",
      "orphanStorageCleanupTable",
      "billingWebhookEventTable",
    ] as const
  ).map((k) => [k, getCachedSchemaCapability(k)] as const);

  if (cachedAll.every(([, v]) => v !== null)) {
    return Object.fromEntries(cachedAll) as SchemaCapabilities;
  }

  const targetClient = (client ?? db) as {
    $queryRaw?: <T = unknown>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
  } | null;

  if (!targetClient || typeof targetClient.$queryRaw !== "function") {
    return null;
  }
  const queryRaw = targetClient.$queryRaw.bind(targetClient);

  const runProbe = async (): Promise<SchemaCapabilities | null> => {
    try {
      const rows = await queryRaw<RawProbeRow[]>`
        SELECT
          EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'Note' AND column_name = 'externalRef'
          ) AS "noteExternalRef",
          EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'ProcessingJob' AND column_name = 'attempts'
          ) AS "processingJobAttempts",
          EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'ProcessingJob' AND column_name = 'updatedAt'
          ) AS "processingJobUpdatedAt",
          EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'ConnectedAccount' AND column_name = 'watchChannelId'
          ) AS "connectedAccountWatch",
          EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'Subscription' AND column_name = 'externalSubscriptionId'
          ) AS "subscriptionBilling",
          EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = 'OrphanStorageCleanup'
          ) AS "orphanStorageCleanupTable",
          EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = 'BillingWebhookEvent'
          ) AS "billingWebhookEventTable"
      `;

      if (!Array.isArray(rows) || rows.length === 0) {
        return null;
      }

      const row = rows[0];
      if (!row || typeof row.noteExternalRef !== "boolean") {
        // E.g. mocked `$queryRaw` returning domain entities instead of our information_schema probe
        return null;
      }

      const detected: SchemaCapabilities = {
        noteExternalRef: Boolean(row.noteExternalRef),
        processingJobQueueColumns:
          Boolean(row.processingJobAttempts) && Boolean(row.processingJobUpdatedAt),
        connectedAccountWatchColumns: Boolean(row.connectedAccountWatch),
        subscriptionBillingColumns: Boolean(row.subscriptionBilling),
        orphanStorageCleanupTable: Boolean(row.orphanStorageCleanupTable),
        billingWebhookEventTable: Boolean(row.billingWebhookEventTable),
      };

      (Object.keys(detected) as SchemaCapabilityKey[]).forEach((key) => {
        markSchemaCapability(key, detected[key]);
      });

      return detected;
    } catch (err) {
      // Transient DB outage or aborted transaction: never cache `false`!
      // Only let real errors propagate cleanly when appropriate; probe returning null lets the caller's
      // actual domain query surface any real connection/auth failure without caching false capabilities.
      if (isTransientDatabaseError(err) || isTransactionAbortedError(err)) {
        throw err;
      }
      return null;
    }
  };

  // Deduplicate top-level probes; if an explicit tx client was passed, execute directly on tx to avoid pool deadlock.
  if (!client || client === db) {
    if (!inFlightProbe) {
      inFlightProbe = runProbe().finally(() => {
        inFlightProbe = null;
      });
    }
    return inFlightProbe;
  }

  return runProbe();
}

async function checkCapability(key: SchemaCapabilityKey): Promise<boolean> {
  const cached = getCachedSchemaCapability(key);
  if (cached !== null) return cached;

  const probed = await probeSchemaCapabilities(db);
  if (probed) {
    return probed[key];
  }

  // Re-check cache in case markSchemaCapability was called, else default optimistic true for mocked unit tests.
  return getCachedSchemaCapability(key) ?? true;
}

/**
 * Checks cached capability synchronously without running a query (safe inside caller-managed transactions
 * and mock environments where unexpected `tx.$queryRaw` calls must never interfere).
 */
export function getSchemaCapabilityCachedOrDefault(
  key: SchemaCapabilityKey,
  defaultValue: boolean
): boolean {
  return getCachedSchemaCapability(key) ?? defaultValue;
}

export function hasNoteExternalRefColumn(): Promise<boolean> {
  return checkCapability("noteExternalRef");
}

export function hasProcessingJobQueueColumns(): Promise<boolean> {
  return checkCapability("processingJobQueueColumns");
}

export function hasConnectedAccountWatchColumns(): Promise<boolean> {
  return checkCapability("connectedAccountWatchColumns");
}

export function hasSubscriptionBillingColumns(): Promise<boolean> {
  return checkCapability("subscriptionBillingColumns");
}

export function hasOrphanStorageCleanupTable(): Promise<boolean> {
  return checkCapability("orphanStorageCleanupTable");
}

export function hasBillingWebhookEventTable(): Promise<boolean> {
  return checkCapability("billingWebhookEventTable");
}
