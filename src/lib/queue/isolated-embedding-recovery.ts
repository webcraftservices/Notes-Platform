/**
 * Isolated Single-Job Embedding Recovery Engine.
 *
 * Strictly scoped fail-closed recovery module for the confirmed stranded
 * `EMBEDDING` ProcessingJob (`4-pBdsLeD8BdFeiqf1UySXyb`). Never instantiates an
 * unrestricted BullMQ `Worker`, never starts global maintenance/reconciliation
 * loops, never calls `dispatchProcessingJob`, and never processes unrelated jobs.
 *
 * Importing this module is side-effect-free. Execution requires explicit
 * confirmation flags and ownership-verified Redis + database CAS guards.
 */

import crypto from "node:crypto";
import { UnrecoverableError, type Job } from "bullmq";
import { Prisma, type JobStatus, type JobType, type MaterialType, type ProcessingStatus } from "@prisma/client";
import { chunkPagedText, chunkText, parseExtractedPages } from "@/lib/chunking";
import { validateProviderConfiguration } from "@/lib/config/production-validation";
import { resolveAzureEmbeddingConfig } from "@/lib/services/embedding-azure";
import { EMBEDDING_DIMENSIONS } from "@/lib/services/embedding";
import { buildQueueJobId, getProcessingQueueName, type QueuedProcessingJobPayload } from "@/lib/queue/dispatcher";
import { redactSensitiveText } from "@/lib/queue/logger";

export const DEFAULT_RECOVERY_LOCK_TTL_MS = 120_000;
export const EMBEDDING_STALE_AFTER_MS = 20 * 60 * 1000;

export const COMPARE_AND_DELETE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export const COMPARE_AND_PEXPIRE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface RecoveryAllowlistSpec {
  jobId: string;
  expectedJobType: JobType;
  expectedMaterialId: string;
  expectedMaterialType: MaterialType;
  expectedMaterialStatus: ProcessingStatus;
  expectedOwnerId: string;
  expectedWorkspaceId: string | null;
  expectedQueueName: string;
}

export const STRANDED_EMBEDDING_RECOVERY_ALLOWLIST: RecoveryAllowlistSpec = {
  jobId: "4-pBdsLeD8BdFeiqf1UySXyb",
  expectedJobType: "EMBEDDING",
  expectedMaterialId: "OPXWSh8LBmVOMppZSse7o",
  expectedMaterialType: "PDF",
  expectedMaterialStatus: "READY",
  expectedOwnerId: "cmt5wejmf0000rat3h30eqgsg",
  expectedWorkspaceId: "cmt5welim0006rat3r9u6sg5k",
  expectedQueueName: "zenote-processing-jobs",
} as const;

export class IsolatedRecoveryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(redactSensitiveText(message));
    this.name = "IsolatedRecoveryError";
    this.code = code;
  }
}

export interface RecoveryCliArgs {
  jobId: string;
  mode: "preflight" | "execute";
  confirmJobId?: string;
  confirmMaterialId?: string;
  json: boolean;
}

export interface RecoveryDbJobRow {
  id: string;
  userId: string;
  materialId: string | null;
  type: JobType;
  status: JobStatus;
  progress: number;
  attempts: number;
  maxAttempts: number;
  workerId: string | null;
  queueJobId: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
}

export interface RecoveryDbMaterialRow {
  id: string;
  ownerId: string;
  workspaceId: string | null;
  groupId: string | null;
  type: MaterialType;
  status: ProcessingStatus;
  deletedAt: Date | null;
  extractedText: string | null;
  extractedPages: Prisma.JsonValue | null;
  group?: { deletedAt: Date | null } | null;
  subject?: { deletedAt: Date | null } | null;
  chapter?: { deletedAt: Date | null; subject?: { deletedAt: Date | null } | null } | null;
  topic?: {
    deletedAt: Date | null;
    chapter?: { deletedAt: Date | null; subject?: { deletedAt: Date | null } | null } | null;
  } | null;
}

export interface RecoveryDbClient {
  processingJob: {
    findUnique(args: { where: { id: string }; select?: Record<string, unknown> }): Promise<RecoveryDbJobRow | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    count(args: { where: Record<string, unknown> }): Promise<number>;
  };
  material: {
    findUnique(args: { where: { id: string }; select?: Record<string, unknown> }): Promise<RecoveryDbMaterialRow | null>;
  };
  materialChunk: {
    count(args: { where: { materialId: string } }): Promise<number>;
  };
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface RecoveryRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, pxToken: "PX", ttlMs: number, nxToken: "NX"): Promise<"OK" | null>;
  pttl(key: string): Promise<number>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export interface RecoveryQueueJobLike {
  id?: string;
  name?: string;
  data?: Partial<QueuedProcessingJobPayload>;
  attemptsMade?: number;
  opts?: { attempts?: number };
  getState(): Promise<string>;
  extendLock(token: string, durationMs: number): Promise<number>;
  moveToCompleted(returnValue: unknown, token: string, fetchNext?: boolean): Promise<unknown>;
  moveToFailed(err: Error, token: string, fetchNext?: boolean): Promise<unknown>;
}

export interface RecoveryQueueLike {
  name?: string;
  opts?: { prefix?: string };
  getJob(jobId: string): Promise<RecoveryQueueJobLike | undefined | null>;
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
}

export interface RecoveryPreflightReport {
  mode: "preflight";
  ready: boolean;
  blockers: string[];
  warnings: string[];
  target: {
    jobId: string;
    queueJobId: string;
    queueName: string;
    materialId: string;
  };
  provider: {
    embeddingProvider: string | null;
    embeddingModel: string | null;
    apiVersion: string | null;
    dimensions: number;
    valid: boolean;
  };
  job: {
    exists: boolean;
    type: string | null;
    status: string | null;
    attempts: number | null;
    maxAttempts: number | null;
    staleMs: number | null;
    isStaleRunning: boolean;
    workerId: string | null;
    queueJobId: string | null;
  };
  material: {
    exists: boolean;
    type: string | null;
    status: string | null;
    deleted: boolean;
    hierarchyDeleted: boolean;
    ownershipValid: boolean;
    hasExtractedPages: boolean;
    hasExtractedText: boolean;
    expectedChunkCount: number;
    existingMaterialChunkCount: number;
    existingEmbeddedChunkCount: number;
  };
  queue: {
    jobFound: boolean;
    state: string | null;
    bullLockPresent: boolean;
    bullLockPttlMs: number | null;
    recoveryLockPresent: boolean;
    unrelatedActiveOrWaitingCount: number;
  };
  otherActiveOrQueuedDbJobsCount: number;
}

export interface RecoveryExecutionResult {
  mode: "execute";
  ok: boolean;
  status: "SUCCEEDED" | "BLOCKED" | "FAILED" | "CANCELLED" | "ABORTED";
  jobId: string;
  materialId: string;
  queueJobId: string;
  dbStatus: string | null;
  chunkCount: number;
  embeddedChunkCount: number;
  queueSettlement: "completed" | "failed" | "skipped" | "settlement_error";
  lockAcquired: boolean;
  lockReleased: boolean;
  blockers: string[];
  warnings: string[];
  error: string | null;
}

export interface RecoveryDependencies {
  db: RecoveryDbClient;
  redis: RecoveryRedisClient;
  queue: RecoveryQueueLike;
  runEmbedding?: (jobId: string) => Promise<void>;
  env?: Record<string, string | undefined>;
  allowlist?: RecoveryAllowlistSpec;
  nowMs?: () => number;
  lockTtlMs?: number;
  tokenGenerator?: () => string;
}

export function scrubRecoveryMessage(
  raw: string,
  env: Record<string, string | undefined> = process.env
): string {
  let out = String(raw);
  const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim();
  if (endpoint) {
    out = out.split(endpoint).join("<redacted_endpoint>");
    try {
      const parsed = new URL(endpoint);
      if (parsed.hostname) {
        out = out.split(parsed.hostname).join("<redacted_endpoint_host>");
      }
    } catch {
      // Ignore malformed endpoint URLs
    }
  }
  return redactSensitiveText(out);
}

/**
 * Parses and strictly validates isolated recovery CLI arguments.
 * Rejects missing, malformed, multiple, wildcard, or batch targets.
 */
export function parseRecoveryCliArgs(argv: string[]): RecoveryCliArgs {
  let jobId: string | undefined;
  let preflightFlag = false;
  let executeFlag = false;
  let confirmJobId: string | undefined;
  let confirmMaterialId: string | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--preflight" || arg === "--dry-run") {
      preflightFlag = true;
    } else if (arg === "--execute") {
      executeFlag = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--all" || arg === "--all-jobs" || arg === "--wildcard") {
      throw new IsolatedRecoveryError("ERR_UNSAFE_BATCH_FLAG", `Batch/wildcard flag "${arg}" is forbidden.`);
    } else if (arg === "--job-id" || arg.startsWith("--job-id=")) {
      const value = arg.startsWith("--job-id=") ? arg.slice("--job-id=".length) : argv[++i];
      if (jobId !== undefined) {
        throw new IsolatedRecoveryError("ERR_MULTIPLE_TARGETS", "Only one --job-id may be supplied.");
      }
      if (!value) {
        throw new IsolatedRecoveryError("ERR_MISSING_JOB_ID", "--job-id requires a single non-empty target job ID.");
      }
      jobId = value;
    } else if (arg === "--confirm-job-id" || arg.startsWith("--confirm-job-id=")) {
      confirmJobId = arg.startsWith("--confirm-job-id=")
        ? arg.slice("--confirm-job-id=".length)
        : argv[++i];
    } else if (arg === "--confirm-material-id" || arg.startsWith("--confirm-material-id=")) {
      confirmMaterialId = arg.startsWith("--confirm-material-id=")
        ? arg.slice("--confirm-material-id=".length)
        : argv[++i];
    } else {
      throw new IsolatedRecoveryError("ERR_UNKNOWN_FLAG", `Unsupported argument "${arg}".`);
    }
  }

  if (preflightFlag && executeFlag) {
    throw new IsolatedRecoveryError("ERR_CONFLICTING_MODE", "Cannot combine --preflight/--dry-run with --execute.");
  }

  if (!jobId) {
    throw new IsolatedRecoveryError("ERR_MISSING_JOB_ID", "Explicit --job-id <id> is required.");
  }

  validateSingleJobIdFormat(jobId);

  if (executeFlag) {
    if (!confirmJobId || confirmJobId !== jobId) {
      throw new IsolatedRecoveryError(
        "ERR_MISSING_CONFIRMATION",
        "--execute requires exact --confirm-job-id matching --job-id."
      );
    }
    if (!confirmMaterialId || !confirmMaterialId.trim()) {
      throw new IsolatedRecoveryError(
        "ERR_MISSING_CONFIRMATION",
        "--execute requires explicit --confirm-material-id."
      );
    }
  }

  return {
    jobId,
    mode: executeFlag ? "execute" : "preflight",
    confirmJobId,
    confirmMaterialId,
    json,
  };
}

export function validateSingleJobIdFormat(jobId: string): void {
  const trimmed = jobId.trim();
  if (!trimmed || trimmed !== jobId) {
    throw new IsolatedRecoveryError("ERR_INVALID_JOB_ID", "Target job ID must not be empty or contain surrounding whitespace.");
  }
  if (trimmed === "all" || trimmed.includes("*") || trimmed.includes("?") || trimmed.includes("%") || trimmed.includes(",")) {
    throw new IsolatedRecoveryError("ERR_WILDCARD_TARGET", "Wildcard, comma-separated, or 'all' targets are forbidden.");
  }
  if (!SAFE_JOB_ID_RE.test(trimmed)) {
    throw new IsolatedRecoveryError("ERR_INVALID_JOB_ID", "Malformed target job ID format.");
  }
}

export function validateRecoveryTargetAllowlist(
  jobId: string,
  allowlist: RecoveryAllowlistSpec = STRANDED_EMBEDDING_RECOVERY_ALLOWLIST,
  confirmMaterialId?: string
): void {
  validateSingleJobIdFormat(jobId);
  if (jobId !== allowlist.jobId) {
    throw new IsolatedRecoveryError(
      "ERR_UNEXPECTED_TARGET",
      `Target job "${jobId}" is not in the authorized isolated recovery allowlist.`
    );
  }
  if (confirmMaterialId !== undefined && confirmMaterialId !== allowlist.expectedMaterialId) {
    throw new IsolatedRecoveryError(
      "ERR_UNEXPECTED_MATERIAL",
      "Confirmation material ID does not match the authorized recovery target."
    );
  }
}

function buildLockKeys(queueName: string, queuePrefix: string, jobId: string, queueJobId: string) {
  return {
    recoveryLockKey: `zenote:recovery:lock:${queueName}:${jobId}`,
    bullLockKey: `${queuePrefix}:${queueName}:${queueJobId}:lock`,
  };
}

function isMaterialHierarchyDeleted(mat: RecoveryDbMaterialRow): boolean {
  return Boolean(
    mat.deletedAt ||
      mat.group?.deletedAt ||
      mat.subject?.deletedAt ||
      mat.chapter?.deletedAt ||
      mat.chapter?.subject?.deletedAt ||
      mat.topic?.deletedAt ||
      mat.topic?.chapter?.deletedAt ||
      mat.topic?.chapter?.subject?.deletedAt
  );
}

function computeExpectedEmbeddingChunks(mat: RecoveryDbMaterialRow): {
  hasExtractedPages: boolean;
  hasExtractedText: boolean;
  chunkCount: number;
} {
  const pages = parseExtractedPages(mat.extractedPages);
  const hasExtractedPages = Boolean(pages && pages.length > 0);
  const hasExtractedText = Boolean(mat.extractedText && mat.extractedText.trim().length > 0);

  if (pages) {
    return {
      hasExtractedPages,
      hasExtractedText,
      chunkCount: chunkPagedText(pages).length,
    };
  }
  if (hasExtractedText && mat.extractedText) {
    return {
      hasExtractedPages,
      hasExtractedText,
      chunkCount: chunkText(mat.extractedText).length,
    };
  }
  return {
    hasExtractedPages: false,
    hasExtractedText: false,
    chunkCount: 0,
  };
}

const JOB_PREFLIGHT_SELECT = {
  id: true,
  userId: true,
  materialId: true,
  type: true,
  status: true,
  progress: true,
  attempts: true,
  maxAttempts: true,
  workerId: true,
  queueJobId: true,
  error: true,
  createdAt: true,
  updatedAt: true,
  startedAt: true,
  completedAt: true,
} as const;

const MATERIAL_PREFLIGHT_SELECT = {
  id: true,
  ownerId: true,
  workspaceId: true,
  groupId: true,
  type: true,
  status: true,
  deletedAt: true,
  extractedText: true,
  extractedPages: true,
  group: { select: { deletedAt: true } },
  subject: { select: { deletedAt: true } },
  chapter: { select: { deletedAt: true, subject: { select: { deletedAt: true } } } },
  topic: {
    select: {
      deletedAt: true,
      chapter: { select: { deletedAt: true, subject: { select: { deletedAt: true } } } },
    },
  },
} as const;

/**
 * Strictly read-only preflight verification across configuration, DB, material,
 * chunk counts, recovery lock, and BullMQ queue state.
 */
export async function inspectStrandedEmbeddingRecoveryPreflight(
  input: { jobId: string },
  deps: RecoveryDependencies
): Promise<RecoveryPreflightReport> {
  const allowlist = deps.allowlist ?? STRANDED_EMBEDDING_RECOVERY_ALLOWLIST;
  const env = deps.env ?? process.env;
  const now = (deps.nowMs ?? Date.now)();
  const blockers: string[] = [];
  const warnings: string[] = [];

  validateRecoveryTargetAllowlist(input.jobId, allowlist);

  const queueName = getProcessingQueueName(env);
  if (queueName !== allowlist.expectedQueueName) {
    blockers.push(`Queue name "${queueName}" does not match expected "${allowlist.expectedQueueName}".`);
  }
  const queueJobId = buildQueueJobId(allowlist.expectedJobType, input.jobId);
  const queuePrefix = deps.queue.opts?.prefix?.trim() || "bull";
  const { recoveryLockKey, bullLockKey } = buildLockKeys(queueName, queuePrefix, input.jobId, queueJobId);

  // 1. Validate embedding provider configuration (no live Azure calls, no secrets)
  const providerCheck = validateProviderConfiguration(env);
  const rawEmbeddingProvider = env.EMBEDDING_PROVIDER?.trim() || null;
  let embeddingModel: string | null = null;
  let apiVersion: string | null = null;
  let azureValid = false;

  if (rawEmbeddingProvider !== "azure") {
    blockers.push(`EMBEDDING_PROVIDER must be "azure" (got ${rawEmbeddingProvider ?? "unset"}).`);
  }
  if (!providerCheck.ok) {
    for (const err of providerCheck.errors) {
      blockers.push(scrubRecoveryMessage(err, env));
    }
  }
  if (rawEmbeddingProvider === "azure" && providerCheck.ok) {
    try {
      const cfg = resolveAzureEmbeddingConfig(env);
      embeddingModel = env.AZURE_OPENAI_EMBEDDING_MODEL?.trim() ? scrubRecoveryMessage(cfg.modelName, env) : "(deployment-scoped)";
      apiVersion = cfg.apiVersion;
      azureValid = true;
    } catch (err) {
      blockers.push(scrubRecoveryMessage(err instanceof Error ? err.message : String(err), env));
    }
  }

  // 2. Read target ProcessingJob & unrelated active DB jobs
  const [job, otherActiveDbJobsCount] = await Promise.all([
    deps.db.processingJob.findUnique({ where: { id: input.jobId }, select: JOB_PREFLIGHT_SELECT }),
    deps.db.processingJob.count({
      where: {
        id: { not: input.jobId },
        status: { in: ["QUEUED", "RUNNING"] },
      },
    }),
  ]);

  let staleMs: number | null = null;
  let isStaleRunning = false;

  if (!job) {
    blockers.push("Target ProcessingJob does not exist.");
  } else {
    if (job.type !== allowlist.expectedJobType) {
      blockers.push(`Unexpected ProcessingJob type "${job.type}" (expected ${allowlist.expectedJobType}).`);
    }
    if (job.materialId !== allowlist.expectedMaterialId) {
      blockers.push(`Unexpected materialId "${job.materialId ?? "null"}" (expected ${allowlist.expectedMaterialId}).`);
    }
    if (job.userId !== allowlist.expectedOwnerId) {
      blockers.push("ProcessingJob userId does not match expected authorized owner.");
    }
    if (job.status !== "RUNNING") {
      blockers.push(`ProcessingJob status is "${job.status}" (expected stale RUNNING for isolated recovery).`);
    } else {
      const refTime = job.startedAt?.getTime() ?? job.createdAt.getTime();
      staleMs = Math.max(0, now - refTime);
      isStaleRunning = staleMs >= EMBEDDING_STALE_AFTER_MS;
      if (!isStaleRunning) {
        blockers.push(
          `ProcessingJob has been RUNNING for only ${Math.floor(staleMs / 1000)}s (must be stale >= ${EMBEDDING_STALE_AFTER_MS / 1000}s).`
        );
      }
    }
    if (job.attempts < 0 || job.attempts + 1 > job.maxAttempts) {
      blockers.push(`ProcessingJob retry budget exhausted (attempts=${job.attempts}, maxAttempts=${job.maxAttempts}).`);
    }
  }

  if (otherActiveDbJobsCount > 0) {
    warnings.push(`${otherActiveDbJobsCount} unrelated active/queued ProcessingJob row(s) exist in PostgreSQL (will remain untouched).`);
  }

  // 3. Read Material, hierarchy, extracted text, and chunk counts
  let mat: RecoveryDbMaterialRow | null = null;
  let expectedChunkCount = 0;
  let hasExtractedPages = false;
  let hasExtractedText = false;
  let existingMaterialChunkCount = 0;
  let existingEmbeddedChunkCount = 0;
  let hierarchyDeleted = false;
  let ownershipValid = false;

  if (job?.materialId) {
    mat = await deps.db.material.findUnique({
      where: { id: job.materialId },
      select: MATERIAL_PREFLIGHT_SELECT,
    });
    if (!mat) {
      blockers.push("Associated Material could not be found.");
    } else {
      hierarchyDeleted = isMaterialHierarchyDeleted(mat);
      ownershipValid =
        mat.ownerId === allowlist.expectedOwnerId &&
        mat.workspaceId === allowlist.expectedWorkspaceId &&
        mat.ownerId === job.userId;

      if (mat.id !== allowlist.expectedMaterialId) {
        blockers.push("Material ID mismatch against allowlist.");
      }
      if (mat.type !== allowlist.expectedMaterialType) {
        blockers.push(`Unexpected Material type "${mat.type}" (expected ${allowlist.expectedMaterialType}).`);
      }
      if (mat.status !== allowlist.expectedMaterialStatus) {
        blockers.push(`Unexpected Material status "${mat.status}" (expected ${allowlist.expectedMaterialStatus}).`);
      }
      if (hierarchyDeleted) {
        blockers.push("Material or its ancestor hierarchy is soft-deleted.");
      }
      if (!ownershipValid) {
        blockers.push("Material ownership/workspace relationship does not match expected target.");
      }

      const chunkMeta = computeExpectedEmbeddingChunks(mat);
      hasExtractedPages = chunkMeta.hasExtractedPages;
      hasExtractedText = chunkMeta.hasExtractedText;
      expectedChunkCount = chunkMeta.chunkCount;

      if (!hasExtractedPages && !hasExtractedText) {
        blockers.push("Material has neither extractedPages nor extractedText persisted.");
      } else if (expectedChunkCount === 0) {
        blockers.push("Extracted text produced 0 deterministic chunks.");
      }

      existingMaterialChunkCount = await deps.db.materialChunk.count({
        where: { materialId: mat.id },
      });
      const embeddedRows = await deps.db.$queryRaw<Array<{ count: number }>>(
        Prisma.sql`SELECT COUNT(*)::int AS count FROM "MaterialChunk" WHERE "materialId" = ${mat.id} AND embedding IS NOT NULL`
      );
      existingEmbeddedChunkCount = Number(embeddedRows?.[0]?.count ?? 0);
      if (existingMaterialChunkCount > 0) {
        warnings.push(
          `Material already has ${existingMaterialChunkCount} MaterialChunk row(s); recovery will atomically replace them.`
        );
      }
    }
  }

  // 4. Inspect Redis recovery lock & BullMQ target job state (read-only)
  const [targetQueueJob, bullLockVal, bullLockPttl, recoveryLockVal, counts] = await Promise.all([
    deps.queue.getJob(queueJobId),
    deps.redis.get(bullLockKey),
    deps.redis.pttl(bullLockKey),
    deps.redis.get(recoveryLockKey),
    deps.queue.getJobCounts("waiting", "active", "delayed", "prioritized"),
  ]);

  const queueState = targetQueueJob ? await targetQueueJob.getState() : null;
  const bullLockPresent = Boolean(bullLockVal);
  const recoveryLockPresent = Boolean(recoveryLockVal);
  const unrelatedActiveOrWaitingCount =
    (counts.waiting ?? 0) +
    (counts.delayed ?? 0) +
    (counts.prioritized ?? 0) +
    Math.max(0, (counts.active ?? 0) - (queueState === "active" ? 1 : 0));

  if (recoveryLockPresent) {
    blockers.push("Isolated recovery Redis lock is already held by another execution.");
  }
  if (!targetQueueJob) {
    blockers.push(`Expected BullMQ job "${queueJobId}" was not found in Redis queue "${queueName}".`);
  } else {
    if (targetQueueJob.data?.jobId && targetQueueJob.data.jobId !== input.jobId) {
      blockers.push("BullMQ job payload jobId does not match target.");
    }
    if (targetQueueJob.data?.type && targetQueueJob.data.type !== allowlist.expectedJobType) {
      blockers.push(`BullMQ job payload type "${targetQueueJob.data.type}" is not ${allowlist.expectedJobType}.`);
    }
    if (queueState !== "active") {
      blockers.push(
        `BullMQ job state is "${queueState ?? "unknown"}" (expected orphaned "active" without lock; refusing concurrent/ambiguous state).`
      );
    }
    if (bullLockPresent) {
      blockers.push("BullMQ job currently holds an active worker lock; refusing to preempt a live worker.");
    }
  }
  if (unrelatedActiveOrWaitingCount > 0) {
    warnings.push(
      `${unrelatedActiveOrWaitingCount} unrelated BullMQ waiting/active/delayed job(s) present (untouched by isolated recovery).`
    );
  }

  return {
    mode: "preflight",
    ready: blockers.length === 0,
    blockers,
    warnings,
    target: {
      jobId: input.jobId,
      queueJobId,
      queueName,
      materialId: allowlist.expectedMaterialId,
    },
    provider: {
      embeddingProvider: rawEmbeddingProvider,
      embeddingModel,
      apiVersion,
      dimensions: EMBEDDING_DIMENSIONS,
      valid: azureValid,
    },
    job: {
      exists: Boolean(job),
      type: job?.type ?? null,
      status: job?.status ?? null,
      attempts: job?.attempts ?? null,
      maxAttempts: job?.maxAttempts ?? null,
      staleMs,
      isStaleRunning,
      workerId: job?.workerId ?? null,
      queueJobId: job?.queueJobId ?? null,
    },
    material: {
      exists: Boolean(mat),
      type: mat?.type ?? null,
      status: mat?.status ?? null,
      deleted: Boolean(mat?.deletedAt),
      hierarchyDeleted,
      ownershipValid,
      hasExtractedPages,
      hasExtractedText,
      expectedChunkCount,
      existingMaterialChunkCount,
      existingEmbeddedChunkCount,
    },
    queue: {
      jobFound: Boolean(targetQueueJob),
      state: queueState,
      bullLockPresent,
      bullLockPttlMs: bullLockPresent ? bullLockPttl : null,
      recoveryLockPresent,
      unrelatedActiveOrWaitingCount,
    },
    otherActiveOrQueuedDbJobsCount: otherActiveDbJobsCount,
  };
}

/**
 * Executes strictly isolated recovery of the single allowlisted EMBEDDING job.
 * Requires explicit confirmation parameters, dual ownership-verified Redis locks,
 * atomic DB compare-and-set transition, DB-grounded completion verification, and
 * ownership-verified BullMQ settlement without popping next jobs.
 */
export async function executeIsolatedEmbeddingRecovery(
  input: {
    jobId: string;
    execute: boolean;
    confirmJobId: string;
    confirmMaterialId: string;
  },
  deps: RecoveryDependencies
): Promise<RecoveryExecutionResult> {
  const allowlist = deps.allowlist ?? STRANDED_EMBEDDING_RECOVERY_ALLOWLIST;
  const env = deps.env ?? process.env;
  const lockTtlMs = deps.lockTtlMs ?? DEFAULT_RECOVERY_LOCK_TTL_MS;
  const genToken = deps.tokenGenerator ?? (() => `recovery:${crypto.randomUUID()}`);

  if (!input.execute) {
    throw new IsolatedRecoveryError("ERR_EXECUTE_FLAG_REQUIRED", "Execution requires explicit execute=true authorization.");
  }
  if (input.confirmJobId !== input.jobId) {
    throw new IsolatedRecoveryError("ERR_CONFIRMATION_MISMATCH", "confirmJobId must exactly match jobId.");
  }
  validateRecoveryTargetAllowlist(input.jobId, allowlist, input.confirmMaterialId);

  const preflight = await inspectStrandedEmbeddingRecoveryPreflight({ jobId: input.jobId }, deps);
  const queueJobId = preflight.target.queueJobId;
  const queueName = preflight.target.queueName;

  if (!preflight.ready) {
    return {
      mode: "execute",
      ok: false,
      status: "BLOCKED",
      jobId: input.jobId,
      materialId: allowlist.expectedMaterialId,
      queueJobId,
      dbStatus: preflight.job.status,
      chunkCount: preflight.material.existingMaterialChunkCount,
      embeddedChunkCount: preflight.material.existingEmbeddedChunkCount,
      queueSettlement: "skipped",
      lockAcquired: false,
      lockReleased: true,
      blockers: preflight.blockers,
      warnings: preflight.warnings,
      error: preflight.blockers.join("; "),
    };
  }

  const queuePrefix = deps.queue.opts?.prefix?.trim() || "bull";
  const { recoveryLockKey, bullLockKey } = buildLockKeys(queueName, queuePrefix, input.jobId, queueJobId);
  const recoveryToken = genToken();
  const bullLockToken = `${recoveryToken}:bull`;

  let recoveryLockOwned = false;
  let bullLockOwned = false;
  let lockLost = false;
  let bullSettledInRedis = false;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  const warnings = [...preflight.warnings];

  const releaseOwnedLock = async (key: string, token: string): Promise<boolean> => {
    try {
      const res = await deps.redis.eval(COMPARE_AND_DELETE_LOCK_LUA, 1, key, token);
      return Number(res) === 1;
    } catch {
      return false;
    }
  };

  try {
    // Step 1: Acquire isolated process recovery lock atomically (NX PX)
    const recSet = await deps.redis.set(recoveryLockKey, recoveryToken, "PX", lockTtlMs, "NX");
    if (recSet !== "OK") {
      return {
        mode: "execute",
        ok: false,
        status: "ABORTED",
        jobId: input.jobId,
        materialId: allowlist.expectedMaterialId,
        queueJobId,
        dbStatus: preflight.job.status,
        chunkCount: preflight.material.existingMaterialChunkCount,
        embeddedChunkCount: preflight.material.existingEmbeddedChunkCount,
        queueSettlement: "skipped",
        lockAcquired: false,
        lockReleased: true,
        blockers: ["Concurrent isolated recovery holds recovery lock."],
        warnings,
        error: "Concurrent isolated recovery holds recovery lock.",
      };
    }
    recoveryLockOwned = true;

    // Step 2: Acquire BullMQ job lock atomically (NX PX) and re-verify active state
    const targetQueueJob = await deps.queue.getJob(queueJobId);
    if (!targetQueueJob) {
      throw new IsolatedRecoveryError("ERR_QUEUE_JOB_MISSING", "BullMQ target job disappeared before lock acquisition.");
    }
    const bullSet = await deps.redis.set(bullLockKey, bullLockToken, "PX", lockTtlMs, "NX");
    if (bullSet !== "OK") {
      throw new IsolatedRecoveryError("ERR_QUEUE_LOCK_CONTENDED", "BullMQ job lock was claimed concurrently by another worker.");
    }
    bullLockOwned = true;

    const postLockState = await targetQueueJob.getState();
    if (postLockState !== "active") {
      throw new IsolatedRecoveryError(
        "ERR_QUEUE_STATE_CHANGED",
        `BullMQ job transitioned to "${postLockState}" during lock acquisition; aborting safely.`
      );
    }

    // Periodic ownership-verified lock renewal
    const renewEveryMs = Math.max(100, Math.floor(lockTtlMs / 3));
    renewTimer = setInterval(() => {
      void (async () => {
        const recExtended = Number(
          await deps.redis.eval(COMPARE_AND_PEXPIRE_LOCK_LUA, 1, recoveryLockKey, recoveryToken, String(lockTtlMs))
        );
        const bullExtended = await targetQueueJob.extendLock(bullLockToken, lockTtlMs).catch(() => 0);
        if (recExtended !== 1 || Number(bullExtended) !== 1) {
          lockLost = true;
        }
      })().catch(() => {
        lockLost = true;
      });
    }, renewEveryMs);
    renewTimer.unref?.();

    // Step 3: Narrowly scoped single-row atomic CAS transition RUNNING -> QUEUED
    const initialJob = await deps.db.processingJob.findUnique({ where: { id: input.jobId } });
    if (
      !initialJob ||
      initialJob.type !== allowlist.expectedJobType ||
      initialJob.materialId !== allowlist.expectedMaterialId ||
      initialJob.userId !== allowlist.expectedOwnerId ||
      initialJob.status !== "RUNNING" ||
      initialJob.attempts < 0 ||
      initialJob.attempts + 1 > initialJob.maxAttempts
    ) {
      throw new IsolatedRecoveryError("ERR_DB_STATE_CHANGED", "ProcessingJob changed unexpectedly before DB CAS transition.");
    }

    if (lockLost || (await deps.redis.get(recoveryLockKey)) !== recoveryToken || (await deps.redis.get(bullLockKey)) !== bullLockToken) {
      throw new IsolatedRecoveryError("ERR_LOCK_LOST", "Lost exclusive recovery lock before database transition.");
    }

    const casResult = await deps.db.processingJob.updateMany({
      where: {
        id: input.jobId,
        type: allowlist.expectedJobType,
        materialId: allowlist.expectedMaterialId,
        userId: allowlist.expectedOwnerId,
        status: "RUNNING",
        attempts: initialJob.attempts,
        startedAt: initialJob.startedAt,
        material: { deletedAt: null },
      },
      data: {
        status: "QUEUED",
        startedAt: null,
        workerId: null,
        queueJobId: null,
        attempts: initialJob.attempts + 1,
        error: null,
      },
    });

    if (casResult.count !== 1) {
      throw new IsolatedRecoveryError(
        "ERR_DB_CAS_CONFLICT",
        "Concurrent modification detected during RUNNING -> QUEUED transition; aborting without execution."
      );
    }

    // Re-confirm lock ownership before calling Azure OpenAI embedding pipeline
    if (lockLost || (await deps.redis.get(recoveryLockKey)) !== recoveryToken || (await deps.redis.get(bullLockKey)) !== bullLockToken) {
      throw new IsolatedRecoveryError("ERR_LOCK_LOST", "Lost exclusive lock before embedding execution.");
    }

    // Step 4: Execute ONLY runEmbeddingJob for this target job
    const runEmbedding =
      deps.runEmbedding ??
      (async (id: string) => {
        const { runEmbeddingJob } = await import("@/lib/ingestion");
        await runEmbeddingJob(id);
      });
    await runEmbedding(input.jobId);

    // Step 5: Verify persisted Postgres outcome strictly (prevent false-success)
    const [afterJob, afterChunkCount, embeddedRows] = await Promise.all([
      deps.db.processingJob.findUnique({ where: { id: input.jobId } }),
      deps.db.materialChunk.count({ where: { materialId: allowlist.expectedMaterialId } }),
      deps.db.$queryRaw<Array<{ count: number }>>(
        Prisma.sql`SELECT COUNT(*)::int AS count FROM "MaterialChunk" WHERE "materialId" = ${allowlist.expectedMaterialId} AND embedding IS NOT NULL`
      ),
    ]);
    const embeddedCount = Number(embeddedRows?.[0]?.count ?? 0);

    if (lockLost) {
      warnings.push("Lock renewal flagged ownership loss during execution; verifying final persisted state conservatively.");
    }

    if (
      afterJob?.status === "SUCCEEDED" &&
      afterJob.completedAt !== null &&
      afterChunkCount >= preflight.material.expectedChunkCount &&
      afterChunkCount > 0 &&
      embeddedCount === afterChunkCount
    ) {
      let queueSettlement: RecoveryExecutionResult["queueSettlement"] = "completed";
      try {
        await targetQueueJob.moveToCompleted(
          {
            recoveredBy: "isolated-embedding-recovery",
            jobId: input.jobId,
            materialId: allowlist.expectedMaterialId,
            chunkCount: afterChunkCount,
          },
          bullLockToken,
          false
        );
        bullSettledInRedis = true;
        bullLockOwned = false;
      } catch (settleErr) {
        queueSettlement = "settlement_error";
        warnings.push(
          `Database SUCCEEDED with chunks committed, but BullMQ completion settlement failed: ${scrubRecoveryMessage(
            settleErr instanceof Error ? settleErr.message : String(settleErr),
            env
          )}`
        );
      }

      return {
        mode: "execute",
        ok: true,
        status: "SUCCEEDED",
        jobId: input.jobId,
        materialId: allowlist.expectedMaterialId,
        queueJobId,
        dbStatus: afterJob.status,
        chunkCount: afterChunkCount,
        embeddedChunkCount: embeddedCount,
        queueSettlement,
        lockAcquired: true,
        lockReleased: true,
        blockers: [],
        warnings,
        error: null,
      };
    }

    if (afterJob?.status === "CANCELLED") {
      let queueSettlement: RecoveryExecutionResult["queueSettlement"] = "failed";
      try {
        await targetQueueJob.moveToFailed(new UnrecoverableError("ProcessingJob was cancelled."), bullLockToken, false);
        bullSettledInRedis = true;
        bullLockOwned = false;
      } catch {
        queueSettlement = "settlement_error";
      }
      return {
        mode: "execute",
        ok: false,
        status: "CANCELLED",
        jobId: input.jobId,
        materialId: allowlist.expectedMaterialId,
        queueJobId,
        dbStatus: afterJob.status,
        chunkCount: afterChunkCount,
        embeddedChunkCount: embeddedCount,
        queueSettlement,
        lockAcquired: true,
        lockReleased: true,
        blockers: [],
        warnings,
        error: "Target ProcessingJob was cancelled before completion.",
      };
    }

    if (afterJob?.status === "FAILED") {
      const safeErr = scrubRecoveryMessage(afterJob.error || "Embedding processing failed.", env);
      let queueSettlement: RecoveryExecutionResult["queueSettlement"] = "failed";
      try {
        await targetQueueJob.moveToFailed(new UnrecoverableError(safeErr), bullLockToken, false);
        bullSettledInRedis = true;
        bullLockOwned = false;
      } catch {
        queueSettlement = "settlement_error";
      }
      return {
        mode: "execute",
        ok: false,
        status: "FAILED",
        jobId: input.jobId,
        materialId: allowlist.expectedMaterialId,
        queueJobId,
        dbStatus: afterJob.status,
        chunkCount: afterChunkCount,
        embeddedChunkCount: embeddedCount,
        queueSettlement,
        lockAcquired: true,
        lockReleased: true,
        blockers: [],
        warnings,
        error: safeErr,
      };
    }

    // False-success guard: pipeline returned without DB SUCCEEDED or without valid embedded chunks
    const falseSuccessReason =
      afterJob?.status === "SUCCEEDED"
        ? `Persisted chunk invariant failed (chunks=${afterChunkCount}, embedded=${embeddedCount}, expected>=${preflight.material.expectedChunkCount}).`
        : `Embedding pipeline ended with non-terminal DB status "${afterJob?.status ?? "null"}"; refusing false-success settlement.`;

    if (afterJob?.status === "QUEUED" || afterJob?.status === "RUNNING") {
      await deps.db.processingJob
        .updateMany({
          where: { id: input.jobId, status: { in: ["QUEUED", "RUNNING"] } },
          data: { status: "FAILED", error: falseSuccessReason, completedAt: new Date() },
        })
        .catch(() => undefined);
    }

    return {
      mode: "execute",
      ok: false,
      status: "FAILED",
      jobId: input.jobId,
      materialId: allowlist.expectedMaterialId,
      queueJobId,
      dbStatus: afterJob?.status ?? null,
      chunkCount: afterChunkCount,
      embeddedChunkCount: embeddedCount,
      queueSettlement: "skipped",
      lockAcquired: true,
      lockReleased: true,
      blockers: [],
      warnings,
      error: falseSuccessReason,
    };
  } catch (err) {
    const msg = scrubRecoveryMessage(err instanceof Error ? err.message : String(err), env);
    return {
      mode: "execute",
      ok: false,
      status: "ABORTED",
      jobId: input.jobId,
      materialId: allowlist.expectedMaterialId,
      queueJobId,
      dbStatus: preflight.job.status,
      chunkCount: preflight.material.existingMaterialChunkCount,
      embeddedChunkCount: preflight.material.existingEmbeddedChunkCount,
      queueSettlement: "skipped",
      lockAcquired: recoveryLockOwned,
      lockReleased: true,
      blockers: [],
      warnings,
      error: msg,
    };
  } finally {
    if (renewTimer) {
      clearInterval(renewTimer);
    }
    if (bullLockOwned && !bullSettledInRedis) {
      await releaseOwnedLock(bullLockKey, bullLockToken);
    }
    if (recoveryLockOwned) {
      await releaseOwnedLock(recoveryLockKey, recoveryToken);
    }
  }
}
