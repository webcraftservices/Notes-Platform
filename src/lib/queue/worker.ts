/**
 * Phase 15 & Stage A — BullMQ Worker Runtime, Scheduled Maintenance Jobs,
 * Distributed Multi-Replica Scheduler Leases, Graceful Shutdown, and Queue Health Telemetry.
 */

import crypto from "crypto";
import os from "os";
import { Worker, type Job } from "bullmq";
import type IORedis from "ioredis";
import {
  createBullMqRedisConnection,
  isBullMqEnabled,
  isStandaloneWorkerEnabled,
  resolveBullMqRedisConfig,
  resolveWorkerMode,
  type WorkerMode,
} from "@/lib/queue/connection";
import { validateProviderConfiguration } from "@/lib/config/production-validation";
import {
  closeProcessingQueue,
  dispatchProcessingJob,
  executeProcessingJobByType,
  getProcessingQueue,
  getProcessingQueueName,
  type QueuedProcessingJobPayload,
} from "@/lib/queue/dispatcher";
import { logRuntimeEvent } from "@/lib/queue/logger";
import { closeJobEventPubSub } from "@/lib/queue/events";
import { emitOperationalMetric } from "@/lib/observability/telemetry";
import { createPhaseTimer } from "@/lib/observability/perf";
import { setEmbeddedWorkerState } from "@/lib/queue/worker-state";
import { db } from "@/lib/db";
import { notifyJobStatusChange } from "@/lib/processing-jobs";
import { hasProcessingJobQueueColumns } from "@/lib/schema-compat";
import {
  pruneCompletedProcessingJobs,
  reconcileStrandedProcessingJobs,
  runScheduledWatchChannelRenewal,
} from "@/lib/queue/reconciliation";

interface WorkerRuntimeState {
  activeWorker: Worker<QueuedProcessingJobPayload> | null;
  activeWorkerConnection: IORedis | null;
  workerStartedAt: Date | null;
  lastHeartbeatAt: Date | null;
  workerDraining: boolean;
  activeJobIds: Set<string>;
  startingPromise: Promise<Worker<QueuedProcessingJobPayload> | null> | null;
  reconciliationTimer: ReturnType<typeof setInterval> | null;
  watchRenewalTimer: ReturnType<typeof setInterval> | null;
  retentionCleanupTimer: ReturnType<typeof setInterval> | null;
}

const WORKER_RUNTIME_STATE_SYMBOL = Symbol.for("zenote.queue.workerRuntimeState");

function getWorkerRuntimeState(): WorkerRuntimeState {
  const globalObj = globalThis as unknown as {
    [WORKER_RUNTIME_STATE_SYMBOL]?: WorkerRuntimeState;
  };
  if (!globalObj[WORKER_RUNTIME_STATE_SYMBOL]) {
    globalObj[WORKER_RUNTIME_STATE_SYMBOL] = {
      activeWorker: null,
      activeWorkerConnection: null,
      workerStartedAt: null,
      lastHeartbeatAt: null,
      workerDraining: false,
      activeJobIds: new Set<string>(),
      startingPromise: null,
      reconciliationTimer: null,
      watchRenewalTimer: null,
      retentionCleanupTimer: null,
    };
  }
  return globalObj[WORKER_RUNTIME_STATE_SYMBOL];
}

/** Default interval for stranded-job reconciliation (5 minutes). */
export const DEFAULT_RECONCILIATION_INTERVAL_MS = 5 * 60 * 1000;

/** Default interval for proactive Google Drive watch-channel renewal (6 hours). */
export const DEFAULT_WATCH_RENEWAL_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Default interval for old completed/failed job pruning (24 hours). */
export const DEFAULT_RETENTION_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface StartWorkerOptions {
  queueName?: string;
  concurrency?: number;
  enableScheduledMaintenance?: boolean;
  reconciliationIntervalMs?: number;
  watchRenewalIntervalMs?: number;
}

export function getWorkerInstanceId(): string {
  return process.env.WORKER_ID?.trim() || `${os.hostname()}-${process.pid}`;
}

export function isWorkerDraining(): boolean {
  return getWorkerRuntimeState().workerDraining;
}

export function isWorkerRedisReady(): boolean {
  if (!isBullMqEnabled()) return true;
  const conn = getWorkerRuntimeState().activeWorkerConnection;
  return Boolean(conn && conn.status === "ready");
}

/**
 * Best-effort persistence of `workerId` and `queueJobId` (Migration 13 columns)
 * onto the active `ProcessingJob` row without failing or delaying execution if
 * schema probes or transient writes fail.
 */
export async function recordWorkerExecutionMetadata(
  jobId: string,
  workerId: string,
  queueJobId?: string | null
): Promise<boolean> {
  if (!jobId || !workerId) return false;
  try {
    const hasCols = await hasProcessingJobQueueColumns();
    if (!hasCols) return false;
    const pj = (
      db as unknown as {
        processingJob?: {
          updateMany?: (args: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => Promise<{ count: number }>;
        };
      }
    ).processingJob;
    if (!pj || typeof pj.updateMany !== "function") return false;
    const res = await pj.updateMany({
      where: { id: jobId, status: { in: ["QUEUED", "RUNNING"] } },
      data: {
        workerId,
        ...(queueJobId ? { queueJobId } : {}),
      },
    });
    return res.count > 0;
  } catch {
    return false;
  }
}

export type SchedulerLeaseFailPolicy = "open" | "closed_when_bullmq";

export interface SchedulerLeaseOptions {
  /**
   * Controls behavior when Redis is unavailable/unreachable:
   *  - `"open"`: Execute locally anyway (appropriate only for DB CAS-guarded idempotent work such as `reconcile`).
   *  - `"closed_when_bullmq"`: Skip tick when `isBullMqEnabled()` is `true` so multi-replica clusters never run
   *    non-atomic external operations (like Google Drive `channels.watch`) uncoordinated; still executes when Redis is disabled.
   */
  failPolicy?: SchedulerLeaseFailPolicy;
  /** Optional explicit Redis client and replica identity (useful for tests & multi-replica simulation). */
  connection?: IORedis | null;
  ownerId?: string;
  renewIntervalMs?: number;
}

export interface SchedulerLeaseResult {
  executed: boolean;
  reason: "lease_acquired" | "ran_without_redis" | "lease_held_by_other" | "skipped_redis_unavailable";
}

const RELEASE_LEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const EXTEND_LEASE_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";

async function waitForRedisReady(conn: IORedis | null, timeoutMs: number = 3_000): Promise<void> {
  if (!conn || conn.status === "ready" || conn.status === "end") return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      conn.off("ready", onDone);
      conn.off("end", onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };

    conn.once("ready", onDone);
    conn.once("end", onDone);
  });
}

/**
 * Coordinates periodic maintenance across multiple `zenote-worker` replicas via
 * Redis `SET key token NX PX <ttlMs>`, periodic compare-and-pexpire lease extension
 * during long-running operations, and compare-and-delete Lua release.
 */
export async function withSchedulerLease(
  taskName: string,
  leaseMs: number,
  fn: () => Promise<void>,
  options: SchedulerLeaseOptions = {}
): Promise<SchedulerLeaseResult> {
  const conn =
    options.connection !== undefined
      ? options.connection
      : getWorkerRuntimeState().activeWorkerConnection;
  const failPolicy = options.failPolicy ?? "open";
  const ownerId = options.ownerId ?? getWorkerInstanceId();

  if (!conn || conn.status !== "ready") {
    if (failPolicy === "closed_when_bullmq" && isBullMqEnabled()) {
      logRuntimeEvent("warn", {
        service: "zenote-worker",
        event: "scheduler_lease_skipped_redis_unavailable",
        workerId: ownerId,
        taskName,
      });
      return { executed: false, reason: "skipped_redis_unavailable" };
    }
    await fn();
    return { executed: true, reason: "ran_without_redis" };
  }

  const lockKey = `${getProcessingQueueName()}:scheduler-lock:${taskName}`;
  const lockToken = `${ownerId}:${crypto.randomUUID()}`;

  let acquired = false;
  try {
    const res = await conn.set(lockKey, lockToken, "PX", leaseMs, "NX");
    acquired = res === "OK";
  } catch (err) {
    if (failPolicy === "closed_when_bullmq" && isBullMqEnabled()) {
      logRuntimeEvent(
        "warn",
        {
          service: "zenote-worker",
          event: "scheduler_lease_skipped_redis_error",
          workerId: ownerId,
          taskName,
        },
        err
      );
      return { executed: false, reason: "skipped_redis_unavailable" };
    }
    await fn();
    return { executed: true, reason: "ran_without_redis" };
  }

  if (!acquired) {
    return { executed: false, reason: "lease_held_by_other" };
  }

  // Renew lease periodically while `fn()` runs so slow operations never overlap on TTL expiry.
  const renewEveryMs =
    options.renewIntervalMs ?? Math.max(1_000, Math.floor(leaseMs / 3));
  const renewTimer = setInterval(() => {
    if (conn.status !== "ready") return;
    void conn
      .eval(EXTEND_LEASE_LUA, 1, lockKey, lockToken, String(leaseMs))
      .catch(() => undefined);
  }, renewEveryMs);
  renewTimer.unref?.();

  try {
    await fn();
    return { executed: true, reason: "lease_acquired" };
  } finally {
    clearInterval(renewTimer);
    if (conn.status === "ready") {
      await conn
        .eval(RELEASE_LEASE_LUA, 1, lockKey, lockToken)
        .catch(() => undefined);
    }
  }
}

/**
 * Starts the durable BullMQ worker and recurring maintenance timers.
 * Idempotent within a single process.
 */
export async function startProcessingWorker(
  options: StartWorkerOptions = {}
): Promise<Worker<QueuedProcessingJobPayload> | null> {
  const state = getWorkerRuntimeState();
  if (state.activeWorker) return state.activeWorker;
  if (state.startingPromise) return state.startingPromise;
  if (!isStandaloneWorkerEnabled()) {
    logRuntimeEvent("warn", {
      service: "zenote-worker",
      event: "worker_activation_blocked_disabled",
      workerId: getWorkerInstanceId(),
    });
    return null;
  }
  const providerValidation = validateProviderConfiguration();
  if (!providerValidation.ok) {
    logRuntimeEvent("error", {
      service: "zenote-worker",
      event: "worker_activation_blocked_invalid_providers",
      workerId: getWorkerInstanceId(),
      errorCount: providerValidation.errors.length,
      errors: providerValidation.errors,
    });
    return null;
  }
  if (!isBullMqEnabled()) return null;

  state.startingPromise = (async () => {
    if (state.activeWorker) return state.activeWorker;
    state.workerDraining = false;

    const queueName = options.queueName ?? getProcessingQueueName();
    const parsedConcurrency = Number(process.env.BULLMQ_WORKER_CONCURRENCY || 3);
    const concurrency =
      options.concurrency ??
      (Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
        ? Math.floor(parsedConcurrency)
        : 3);

    const connection = createBullMqRedisConnection({
      maxRetriesPerRequest: null,
    });

    connection.on("error", (err) => {
      logRuntimeEvent(
        "error",
        {
          service: "zenote-worker",
          event: "redis_connection_error",
          workerId: getWorkerInstanceId(),
        },
        err
      );
    });

    connection.on("ready", () => {
      logRuntimeEvent("info", {
        service: "zenote-worker",
        event: "redis_connected",
        workerId: getWorkerInstanceId(),
        queueName,
      });
    });

    const worker = new Worker<QueuedProcessingJobPayload>(
      queueName,
      async (job: Job<QueuedProcessingJobPayload>) => {
        const startedAt = Date.now();
        state.lastHeartbeatAt = new Date();
        const { jobId, type } = job.data;
        if (!jobId || !type) return;

        logRuntimeEvent("info", {
          service: "zenote-worker",
          event: "job_started",
          workerId: getWorkerInstanceId(),
          jobId,
          queueJobId: job.id ?? null,
          type,
        });

        state.activeJobIds.add(jobId);
        try {
          await recordWorkerExecutionMetadata(jobId, getWorkerInstanceId(), job.id ?? null);
          await executeProcessingJobByType(jobId, type);
          state.lastHeartbeatAt = new Date();
          const durationMs = Date.now() - startedAt;

          const settledJob = await (
            db as unknown as {
              processingJob?: {
                findUnique?: (args: {
                  where: { id: string };
                  select: { status: true };
                }) => Promise<{ status?: string } | null>;
              };
            }
          ).processingJob
            ?.findUnique?.({
              where: { id: jobId },
              select: { status: true },
            })
            .catch(() => null);

          const finalStatus = settledJob?.status ?? "SUCCEEDED";
          if (finalStatus === "FAILED") {
            logRuntimeEvent("warn", {
              service: "zenote-worker",
              event: "job_finished_with_failure",
              outcome: "failed",
              workerId: getWorkerInstanceId(),
              jobId,
              queueJobId: job.id ?? null,
              type,
              durationMs,
            });
            void emitOperationalMetric("worker.job.failed", 1, {
              type: "count",
              tags: [`job_type:${type}`],
              properties: {
                jobId,
                type,
                workerId: getWorkerInstanceId(),
                outcome: "failed",
              },
            });
            return;
          }

          const outcome = finalStatus === "CANCELLED" ? "cancelled" : "succeeded";
          logRuntimeEvent("info", {
            service: "zenote-worker",
            event: "job_finished",
            outcome,
            workerId: getWorkerInstanceId(),
            jobId,
            queueJobId: job.id ?? null,
            type,
            durationMs,
          });

          void emitOperationalMetric("worker.job.completed", 1, {
            type: "count",
            tags: [`job_type:${type}`],
            properties: { jobId, type, workerId: getWorkerInstanceId(), outcome },
          });
          void emitOperationalMetric("worker.job.duration_ms", durationMs, {
            type: "gauge",
            tags: [`job_type:${type}`],
            properties: { jobId, type, workerId: getWorkerInstanceId(), outcome },
          });
        } finally {
          state.activeJobIds.delete(jobId);
        }
      },
      {
        connection,
        concurrency,
        // Conservation settings for Upstash Redis Free Tier:
        // 60s stalled-job check interval and 30s drain delay minimize idle Redis commands.
        stalledInterval: 60_000,
        drainDelay: 30,
      }
    );

    worker.on("completed", () => {
      state.lastHeartbeatAt = new Date();
    });

    worker.on("failed", (job, err) => {
      state.lastHeartbeatAt = new Date();
      const jobType = job?.data?.type ?? "unknown";
      logRuntimeEvent(
        "error",
        {
          service: "zenote-worker",
          event: "job_failed",
          workerId: getWorkerInstanceId(),
          queueJobId: job?.id ?? null,
          jobId: job?.data?.jobId ?? null,
          type: job?.data?.type ?? null,
        },
        err
      );
      void emitOperationalMetric("worker.job.failed", 1, {
        type: "count",
        tags: [`job_type:${jobType}`],
        properties: { jobId: job?.data?.jobId ?? "unknown", type: jobType, workerId: getWorkerInstanceId() },
      });
    });

    state.activeWorker = worker;
    state.activeWorkerConnection = connection;
    state.workerStartedAt = new Date();
    state.lastHeartbeatAt = new Date();
    setEmbeddedWorkerState({
      isActive: () => Boolean(state.activeWorker),
      isDraining: () => state.workerDraining,
      isRedisReady: () => isWorkerRedisReady(),
    });

    if (options.enableScheduledMaintenance !== false) {
      startMaintenanceSchedulers({
        reconciliationIntervalMs: options.reconciliationIntervalMs,
        watchRenewalIntervalMs: options.watchRenewalIntervalMs,
      });
    }

    return worker;
  })().finally(() => {
    state.startingPromise = null;
  });

  return state.startingPromise;
}

/**
 * Executes a single lease-guarded reconciliation pass. Exported so startup hooks
 * can sequence initial DB recovery/reconciliation explicitly without running
 * concurrent DB bursts during server boot.
 */
export async function runStartupReconciliationPass(
  trigger: "startup" | "interval" = "startup"
): Promise<void> {
  if (trigger === "startup" && isBullMqEnabled()) {
    await waitForRedisReady(getWorkerRuntimeState().activeWorkerConnection, 3_000);
  }
  const perf = createPhaseTimer("worker.reconciliation", { service: "zenote-worker" });
  await withSchedulerLease(
    "reconcile",
    60_000,
    async () => {
      const startedAt = Date.now();
      const summary = await perf.measure("reconcile_jobs", () =>
        reconcileStrandedProcessingJobs({
          dispatchFn: async (jobId, type) => {
            await dispatchProcessingJob(jobId, type, { replaceStaleQueueJob: true });
          },
        })
      );
      if (
        summary.requeuedJobs > 0 ||
        summary.failedExhaustedJobs > 0 ||
        summary.strandedMaterialsRecovered > 0
      ) {
        logRuntimeEvent("info", {
          service: "zenote-worker",
          event: `reconciliation_${trigger}`,
          workerId: getWorkerInstanceId(),
          durationMs: Date.now() - startedAt,
          ...summary,
        });
        void emitOperationalMetric(
          "worker.reconciliation.recovered",
          summary.requeuedJobs + summary.failedExhaustedJobs + summary.strandedMaterialsRecovered,
          {
            type: "count",
            tags: [`trigger:${trigger}`],
            properties: { workerId: getWorkerInstanceId(), ...summary },
          }
        );
      }
      perf.emit({ trigger, scannedJobs: summary.scannedJobs });
    },
    { failPolicy: "open" }
  );
}

/**
 * Starts periodic background timers for:
 *   1. Stranded `ProcessingJob` & Google Drive `PROCESSING` material reconciliation
 *   2. Proactive Google Drive watch-channel renewal (`LIM-18` Part 3)
 *   3. Completed/failed `ProcessingJob` retention cleanup
 */
export function startMaintenanceSchedulers(
  options: {
    reconciliationIntervalMs?: number;
    watchRenewalIntervalMs?: number;
    retentionCleanupIntervalMs?: number;
    runImmediateReconciliation?: boolean;
  } = {}
): void {
  stopMaintenanceSchedulers();

  const reconcileMs =
    options.reconciliationIntervalMs ?? DEFAULT_RECONCILIATION_INTERVAL_MS;
  const watchMs =
    options.watchRenewalIntervalMs ?? DEFAULT_WATCH_RENEWAL_INTERVAL_MS;
  const retentionMs =
    options.retentionCleanupIntervalMs ?? DEFAULT_RETENTION_CLEANUP_INTERVAL_MS;

  if (options.runImmediateReconciliation !== false) {
    void runStartupReconciliationPass("startup").catch((err) => {
      logRuntimeEvent(
        "error",
        {
          service: "zenote-worker",
          event: "reconciliation_startup_failed",
          workerId: getWorkerInstanceId(),
        },
        err
      );
    });
  }

  const state = getWorkerRuntimeState();

  state.reconciliationTimer = setInterval(() => {
    state.lastHeartbeatAt = new Date();
    void runStartupReconciliationPass("interval").catch((err) => {
      logRuntimeEvent(
        "error",
        {
          service: "zenote-worker",
          event: "reconciliation_interval_failed",
          workerId: getWorkerInstanceId(),
        },
        err
      );
    });
  }, reconcileMs);
  state.reconciliationTimer.unref?.();

  state.watchRenewalTimer = setInterval(() => {
    state.lastHeartbeatAt = new Date();
    void withSchedulerLease(
      "watch-renewal",
      120_000,
      async () => {
        await runScheduledWatchChannelRenewal();
      },
      { failPolicy: "closed_when_bullmq" }
    ).catch((err) => {
      logRuntimeEvent(
        "error",
        {
          service: "zenote-worker",
          event: "watch_renewal_failed",
          workerId: getWorkerInstanceId(),
        },
        err
      );
    });
  }, watchMs);
  state.watchRenewalTimer.unref?.();

  state.retentionCleanupTimer = setInterval(() => {
    void withSchedulerLease(
      "retention-cleanup",
      120_000,
      async () => {
        await pruneCompletedProcessingJobs(30);
      },
      { failPolicy: "closed_when_bullmq" }
    ).catch(() => undefined);
  }, retentionMs);
  state.retentionCleanupTimer.unref?.();
}

export function stopMaintenanceSchedulers(): void {
  const state = getWorkerRuntimeState();
  if (state.reconciliationTimer) {
    clearInterval(state.reconciliationTimer);
    state.reconciliationTimer = null;
  }
  if (state.watchRenewalTimer) {
    clearInterval(state.watchRenewalTimer);
    state.watchRenewalTimer = null;
  }
  if (state.retentionCleanupTimer) {
    clearInterval(state.retentionCleanupTimer);
    state.retentionCleanupTimer = null;
  }
}

/**
 * Gracefully stops the active BullMQ worker, maintenance timers, worker Redis socket,
 * and shared producer queue.
 */
export async function stopProcessingWorker(): Promise<void> {
  const state = getWorkerRuntimeState();
  state.workerDraining = true;
  stopMaintenanceSchedulers();

  if (state.activeWorker) {
    const w = state.activeWorker;
    state.activeWorker = null;
    state.workerStartedAt = null;
    state.lastHeartbeatAt = null;
    await w.close().catch(() => undefined);
  }

  // If any jobs remained incomplete after worker closure, release them immediately
  if (state.activeJobIds.size > 0) {
    await releaseIncompleteActiveJobsOnShutdown().catch(() => 0);
  }

  setEmbeddedWorkerState(null);

  if (state.activeWorkerConnection) {
    const conn = state.activeWorkerConnection;
    state.activeWorkerConnection = null;
    try {
      if (conn.status !== "end") {
        await Promise.race([
          conn.quit().catch(() => conn.disconnect()),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
    } finally {
      if (conn.status !== "end") {
        conn.disconnect();
      }
    }
  }

  await closeProcessingQueue();
  await closeJobEventPubSub();
}

/** Returns the set of jobIds currently executing on this worker instance. */
export function getActiveJobIds(): string[] {
  return Array.from(getWorkerRuntimeState().activeJobIds);
}

/**
 * Scale-Down / Interruption Safety:
 * When a worker replica is shutting down (e.g. ACA scale-in, SIGTERM, watchdog timeout),
 * any active jobs that did not complete within the shutdown grace period are atomically
 * reset from `RUNNING` back to `QUEUED` in PostgreSQL. This allows surviving worker replicas
 * to claim and process them immediately, eliminating 15–45 minute stalled job timeouts.
 */
export async function releaseIncompleteActiveJobsOnShutdown(): Promise<number> {
  const activeIds = getActiveJobIds();
  if (activeIds.length === 0) return 0;

  try {
    const res = await (db as unknown as {
      processingJob?: {
        updateMany?: (args: {
          where: { id: { in: string[] }; status: string };
          data: { status: string; startedAt: null; workerId?: null };
        }) => Promise<{ count: number }>;
      };
    }).processingJob?.updateMany?.({
      where: {
        id: { in: activeIds },
        status: "RUNNING",
      },
      data: {
        status: "QUEUED",
        startedAt: null,
        workerId: null,
      },
    });

    const count = res?.count ?? 0;
    if (count > 0) {
      logRuntimeEvent("warn", {
        service: "zenote-worker",
        event: "scale_down_active_jobs_released_to_queued",
        workerId: getWorkerInstanceId(),
        jobIds: activeIds,
        releasedCount: count,
      });

      for (const id of activeIds) {
        try {
          notifyJobStatusChange({
            jobId: id,
            status: "QUEUED",
            progress: 0,
          });
        } catch {}
      }
    }
    return count;
  } catch (err) {
    logRuntimeEvent(
      "error",
      {
        service: "zenote-worker",
        event: "scale_down_active_jobs_release_failed",
        workerId: getWorkerInstanceId(),
        jobIds: activeIds,
      },
      err
    );
    return 0;
  }
}

export interface QueueHealthStatus {
  configured: boolean;
  mode: "bullmq" | "in_process";
  workerMode: WorkerMode;
  queueName: string;
  redisSource: string | null;
  workerActive: boolean;
  draining: boolean;
  workerStartedAt: string | null;
  lastHeartbeatAt: string | null;
  counts?: {
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
  };
  error?: string;
}

/**
 * Reports safe, credential-free queue and worker health telemetry for `/api/health`.
 */
export async function checkQueueHealth(): Promise<QueueHealthStatus> {
  const state = getWorkerRuntimeState();
  const resolved = resolveBullMqRedisConfig();
  const enabled = isBullMqEnabled();
  const workerMode = resolveWorkerMode();

  if (!resolved || !enabled) {
    return {
      configured: Boolean(resolved),
      mode: "in_process",
      workerMode,
      queueName: getProcessingQueueName(),
      redisSource: resolved?.source ?? null,
      workerActive: Boolean(state.activeWorker),
      draining: state.workerDraining,
      workerStartedAt: state.workerStartedAt?.toISOString() ?? null,
      lastHeartbeatAt: state.lastHeartbeatAt?.toISOString() ?? null,
    };
  }

  try {
    const queue = getProcessingQueue();
    if (!queue) {
      return {
        configured: true,
        mode: "in_process",
        workerMode,
        queueName: getProcessingQueueName(),
        redisSource: resolved.source,
        workerActive: Boolean(state.activeWorker),
        draining: state.workerDraining,
        workerStartedAt: state.workerStartedAt?.toISOString() ?? null,
        lastHeartbeatAt: state.lastHeartbeatAt?.toISOString() ?? null,
      };
    }

    const counts = await Promise.race([
      queue.getJobCounts("waiting", "active", "completed", "failed", "delayed"),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Queue health check timed out")), 1500)
      ),
    ]);

    return {
      configured: true,
      mode: "bullmq",
      workerMode,
      queueName: getProcessingQueueName(),
      redisSource: resolved.source,
      workerActive: Boolean(state.activeWorker),
      draining: state.workerDraining,
      workerStartedAt: state.workerStartedAt?.toISOString() ?? null,
      lastHeartbeatAt: state.lastHeartbeatAt?.toISOString() ?? null,
      counts: {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
      },
    };
  } catch (err) {
    return {
      configured: true,
      mode: "in_process",
      workerMode,
      queueName: getProcessingQueueName(),
      redisSource: resolved.source,
      workerActive: Boolean(state.activeWorker),
      draining: state.workerDraining,
      workerStartedAt: state.workerStartedAt?.toISOString() ?? null,
      lastHeartbeatAt: state.lastHeartbeatAt?.toISOString() ?? null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
