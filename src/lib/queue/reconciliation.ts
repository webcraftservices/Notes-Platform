/**
 * Phase 15 (Workstreams A & B) — Crash Recovery, Stranded Job Reconciliation,
 * Scheduled Watch-Channel Renewal, and Job Retention Cleanup.
 *
 * Closes Phase 14 `LIM-18` by ensuring:
 *   1. Stranded `QUEUED` or stale `RUNNING` `ProcessingJob` rows across
 *      `GOOGLE_SYNC`, `DOCUMENT_EXTRACTION`, `TRANSCRIPTION`, `EMBEDDING`, and
 *      `AI_NOTE_GENERATION` are automatically recovered and re-dispatched (or
 *      settled cleanly once retry limits are reached).
 *   2. Google Drive `Material` rows left in `status: "PROCESSING"` or
 *      `externalRef.syncStatus === "SYNCING"` after an interrupted sync/webhook
 *      are detected and re-queued for `GOOGLE_SYNC`.
 *   3. Expiring Google Drive watch channels are renewed on a recurring schedule
 *      even when users do not manually trigger `/api/integrations/google/sync`.
 */

import type { JobType, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  createJobIfNoneActiveWithin,
  INTERRUPTED_JOB_MESSAGE,
  notifyJobStatusChange,
  staleAfterMs,
} from "@/lib/processing-jobs";
import { renewExpiringWatchChannels } from "@/lib/google-drive-sync";
import { retryPendingOrphanStorageCleanups } from "@/lib/services/storage-cleanup";
import {
  hasProcessingJobQueueColumns,
  isMissingSchemaColumnError,
} from "@/lib/schema-compat";
import { releaseReservation } from "@/lib/billing/entitlements";

export interface ReconciliationSummary {
  scannedJobs: number;
  requeuedJobs: number;
  failedExhaustedJobs: number;
  strandedMaterialsRecovered: number;
  requeuedJobIds: string[];
  failedJobIds: string[];
}

const RECONCILE_ELIGIBLE_TYPES: JobType[] = [
  "GOOGLE_SYNC",
  "DOCUMENT_EXTRACTION",
  "TRANSCRIPTION",
  "EMBEDDING",
  "AI_NOTE_GENERATION",
];

const PROCESSING_JOB_SELECT = {
  id: true,
  userId: true,
  materialId: true,
  type: true,
  status: true,
  createdAt: true,
  startedAt: true,
  attempts: true,
  maxAttempts: true,
  updatedAt: true,
} as const;

const PROCESSING_JOB_FALLBACK_SELECT = {
  id: true,
  userId: true,
  materialId: true,
  type: true,
  status: true,
  createdAt: true,
  startedAt: true,
} as const;

/** Minimum age before an unclaimed `QUEUED` job is considered stranded by a restart. */
export const DEFAULT_QUEUED_STRANDED_MS = 30_000;

/**
 * Reconciles stranded `ProcessingJob` rows and stuck Google Drive `PROCESSING`
 * materials, optionally re-dispatching recovered jobs through `dispatcher`.
 */
export async function reconcileStrandedProcessingJobs(
  options: {
    queuedStrandedAfterMs?: number;
    runningStaleOverrideMs?: number;
    maxJobs?: number;
    dispatchFn?: (jobId: string, type: JobType) => Promise<void> | void;
  } = {}
): Promise<ReconciliationSummary> {
  const queuedStrandedMs = options.queuedStrandedAfterMs ?? DEFAULT_QUEUED_STRANDED_MS;
  const maxJobs = options.maxJobs ?? 50;
  const now = Date.now();
  const queuedCutoff = new Date(now - queuedStrandedMs);

  const summary: ReconciliationSummary = {
    scannedJobs: 0,
    requeuedJobs: 0,
    failedExhaustedJobs: 0,
    strandedMaterialsRecovered: 0,
    requeuedJobIds: [],
    failedJobIds: [],
  };

  type CandidateJob = {
    id: string;
    userId: string;
    materialId: string | null;
    type: JobType;
    status: string;
    createdAt: Date;
    startedAt: Date | null;
    attempts?: number | null;
    maxAttempts?: number | null;
    updatedAt?: Date | null;
  };

  let candidates: CandidateJob[] = [];
  let hasAttemptsColumn = await hasProcessingJobQueueColumns();

  try {
    if (hasAttemptsColumn) {
      try {
        candidates = (await db.processingJob.findMany({
          where: {
            type: { in: RECONCILE_ELIGIBLE_TYPES },
            status: { in: ["QUEUED", "RUNNING"] },
          },
          orderBy: { createdAt: "asc" },
          take: maxJobs,
          select: PROCESSING_JOB_SELECT,
        })) as CandidateJob[];
      } catch (queryErr: unknown) {
        if (isMissingSchemaColumnError(queryErr)) {
          hasAttemptsColumn = false;
          candidates = (await db.processingJob.findMany({
            where: {
              type: { in: RECONCILE_ELIGIBLE_TYPES },
              status: { in: ["QUEUED", "RUNNING"] },
            },
            orderBy: { createdAt: "asc" },
            take: maxJobs,
            select: PROCESSING_JOB_FALLBACK_SELECT,
          })) as CandidateJob[];
        } else {
          throw queryErr;
        }
      }
    } else {
      candidates = (await db.processingJob.findMany({
        where: {
          type: { in: RECONCILE_ELIGIBLE_TYPES },
          status: { in: ["QUEUED", "RUNNING"] },
        },
        orderBy: { createdAt: "asc" },
        take: maxJobs,
        select: PROCESSING_JOB_FALLBACK_SELECT,
      })) as CandidateJob[];
    }
  } catch {
    return summary;
  }

  candidates = candidates ?? [];
  summary.scannedJobs = candidates.length;

  for (const job of candidates) {
    const staleThreshold = options.runningStaleOverrideMs ?? staleAfterMs(job.type);
    const runningCutoff = new Date(now - staleThreshold);
    const attempts = typeof job.attempts === "number" ? job.attempts : 0;
    const maxAttempts = typeof job.maxAttempts === "number" ? job.maxAttempts : 3;

    // For initial QUEUED jobs (attempts === 0), measure pickup wait from createdAt unless
    // updatedAt is newer (indicating a recent scale-down or shutdown requeue).
    // Once recovered (attempts > 0), measure from updatedAt so back-to-back reconciler
    // runs grant a fresh pickup grace window instead of burning retry attempts immediately.
    const isRequeued = attempts > 0 || (Boolean(job.updatedAt) && job.updatedAt!.getTime() > job.createdAt.getTime());
    const queuedSince =
      isRequeued && job.updatedAt ? job.updatedAt : job.createdAt;
    const isStrandedQueued =
      job.status === "QUEUED" && queuedSince.getTime() <= queuedCutoff.getTime();
    const isStaleRunning =
      job.status === "RUNNING" &&
      ((job.startedAt && job.startedAt.getTime() <= runningCutoff.getTime()) ||
        (!job.startedAt && job.createdAt.getTime() <= runningCutoff.getTime()));

    if (!isStrandedQueued && !isStaleRunning) {
      continue;
    }

    // Check if the associated Material was soft-deleted
    if (job.materialId) {
      const mat = await db.material.findUnique({
        where: { id: job.materialId },
        select: { deletedAt: true, extractedText: true, storageKey: true },
      });
      if (!mat || mat.deletedAt !== null) {
        if (!hasAttemptsColumn && typeof (db as unknown as { $executeRaw?: unknown }).$executeRaw === "function") {
          const nowDate = new Date();
          await (db as unknown as { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number> }).$executeRaw`
            UPDATE "ProcessingJob"
            SET "status" = 'CANCELLED'::"JobStatus", "completedAt" = ${nowDate}
            WHERE "id" = ${job.id} AND "status" IN ('QUEUED'::"JobStatus", 'RUNNING'::"JobStatus")
          `;
        } else {
          await db.processingJob.updateMany({
            where: { id: job.id, status: { in: ["QUEUED", "RUNNING"] } },
            data: { status: "CANCELLED", completedAt: new Date() },
          });
        }
        notifyJobStatusChange({
          jobId: job.id,
          userId: job.userId,
          materialId: job.materialId,
          type: job.type,
          status: "CANCELLED",
        });
        continue;
      }
    }

    if (attempts + 1 <= maxAttempts) {
      let count = 0;
      if (hasAttemptsColumn) {
        try {
          const res = await db.processingJob.updateMany({
            where: { id: job.id, status: job.status as any, attempts },
            data: {
              status: "QUEUED",
              startedAt: null,
              workerId: null,
              attempts: attempts + 1,
              error: null,
            },
          });
          count = res.count;
        } catch (updateErr: unknown) {
          const errObj = updateErr as { code?: string; message?: string };
          const isColErr =
            errObj?.code === "42703" ||
            String(errObj?.message || "").includes("42703") ||
            String(errObj?.message || "").includes("attempts");
          if (isColErr) {
            hasAttemptsColumn = false;
          } else {
            throw updateErr;
          }
        }
      }
      if (!hasAttemptsColumn) {
        const dbRaw = db as unknown as {
          $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
        };
        if (typeof dbRaw.$executeRaw === "function") {
          count = await dbRaw.$executeRaw`
            UPDATE "ProcessingJob"
            SET "status" = 'QUEUED'::"JobStatus",
                "startedAt" = NULL,
                "error" = NULL
            WHERE "id" = ${job.id}
              AND "status"::text = ${job.status}
          `;
        } else {
          const res = await db.processingJob.updateMany({
            where: { id: job.id, status: job.status as any },
            data: {
              status: "QUEUED",
              startedAt: null,
              error: null,
            },
          });
          count = res.count;
        }
      }
      if (count === 1) {
        summary.requeuedJobs += 1;
        summary.requeuedJobIds.push(job.id);
        notifyJobStatusChange({
          jobId: job.id,
          userId: job.userId,
          materialId: job.materialId,
          type: job.type,
          status: "QUEUED",
          progress: 0,
        });
        if (options.dispatchFn) {
          await options.dispatchFn(job.id, job.type);
        }
      }
    } else {
      let count = 0;
      if (hasAttemptsColumn) {
        try {
          const res = await db.processingJob.updateMany({
            where: { id: job.id, status: job.status as any, attempts },
            data: {
              status: "FAILED",
              error: INTERRUPTED_JOB_MESSAGE,
              completedAt: new Date(),
            },
          });
          count = res.count;
        } catch (updateErr: unknown) {
          const errObj = updateErr as { code?: string; message?: string };
          const isColErr =
            errObj?.code === "42703" ||
            String(errObj?.message || "").includes("42703") ||
            String(errObj?.message || "").includes("attempts");
          if (isColErr) {
            hasAttemptsColumn = false;
          } else {
            throw updateErr;
          }
        }
      }
      if (!hasAttemptsColumn) {
        const dbRaw = db as unknown as {
          $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
        };
        if (typeof dbRaw.$executeRaw === "function") {
          const completedAt = new Date();
          count = await dbRaw.$executeRaw`
            UPDATE "ProcessingJob"
            SET "status" = 'FAILED'::"JobStatus",
                "error" = ${INTERRUPTED_JOB_MESSAGE},
                "completedAt" = ${completedAt}
            WHERE "id" = ${job.id}
              AND "status"::text = ${job.status}
          `;
        } else {
          const res = await db.processingJob.updateMany({
            where: { id: job.id, status: job.status as any },
            data: {
              status: "FAILED",
              error: INTERRUPTED_JOB_MESSAGE,
              completedAt: new Date(),
            },
          });
          count = res.count;
        }
      }
      if (count === 1) {
        summary.failedExhaustedJobs += 1;
        summary.failedJobIds.push(job.id);
        const quotaReservationDelegate = (
          db as unknown as { quotaReservation?: { findFirst?: (a: unknown) => Promise<{ id: string } | null> } }
        ).quotaReservation;
        if (typeof quotaReservationDelegate?.findFirst === "function") {
          const linkedRes = await quotaReservationDelegate
            .findFirst({ where: { jobId: job.id, status: "RESERVED" }, select: { id: true } })
            .catch(() => null);
          if (linkedRes?.id) {
            await releaseReservation({
              reservationId: linkedRes.id,
              reason: "Stranded job exceeded retry limit during reconciliation",
            }).catch(() => undefined);
          }
        }
        notifyJobStatusChange({
          jobId: job.id,
          userId: job.userId,
          materialId: job.materialId,
          type: job.type,
          status: "FAILED",
          error: INTERRUPTED_JOB_MESSAGE,
        });
        if (job.materialId) {
          await settleStrandedMaterial(job.materialId);
        }
      }
    }
  }

  // Also scan for Google Drive Materials stuck in status="PROCESSING" that have no
  // active GOOGLE_SYNC job (e.g., process crashed after Material update or job expired).
  if (typeof db.material?.findMany === "function") {
    try {
      const processingMaterials = await db.material.findMany({
        where: {
          deletedAt: null,
          status: "PROCESSING",
          createdAt: { lte: queuedCutoff },
        },
        take: maxJobs,
      });

      for (const mat of (processingMaterials ?? [])) {
        const ref = mat.externalRef as Record<string, unknown> | null;
        if (!ref || ref.provider !== "google_drive" || typeof ref.fileId !== "string") {
          continue;
        }

        let activeJob = null;
        try {
          activeJob = await db.processingJob.findFirst({
            where: {
              materialId: mat.id,
              type: "GOOGLE_SYNC",
              status: { in: ["QUEUED", "RUNNING"] },
            },
            select: { id: true },
          });
        } catch {
          // Fallback for missing columns or schema differences
          activeJob = await db.processingJob.findFirst({
            where: {
              materialId: mat.id,
              type: "GOOGLE_SYNC",
              status: { in: ["QUEUED", "RUNNING"] },
            },
          }).catch(() => null);
        }
        if (activeJob) continue;

        // Check how many failed GOOGLE_SYNC jobs already exist for this material recently
        const recentFailedCount =
          typeof db.processingJob?.count === "function"
            ? await db.processingJob.count({
                where: {
                  materialId: mat.id,
                  type: "GOOGLE_SYNC",
                  status: "FAILED",
                },
              })
            : 0;

        if (recentFailedCount >= 3) {
          await settleStrandedMaterial(mat.id);
          continue;
        }

        const created = await db.$transaction((tx) =>
          createJobIfNoneActiveWithin(tx, {
            userId: mat.ownerId,
            materialId: mat.id,
            type: "GOOGLE_SYNC",
          })
        );

        if (created.created && created.job) {
          summary.strandedMaterialsRecovered += 1;
          summary.requeuedJobIds.push(created.job.id);
          if (options.dispatchFn) {
            await options.dispatchFn(created.job.id, "GOOGLE_SYNC");
          }
        }
      }
    } catch {
      // Non-fatal: transient DB failures during stranded-material sweep will retry
      // on the next reconciliation cycle without aborting already-completed job metrics.
    }
  }

  // Best-effort durable retry of any pending OrphanStorageCleanup rows so failed
  // object deletions survive web/worker restarts without blocking job recovery.
  try {
    if (typeof retryPendingOrphanStorageCleanups === "function") {
      await retryPendingOrphanStorageCleanups();
    }
  } catch {
    // Non-fatal: storage outages will retry on the next reconciliation cycle.
  }

  return summary;
}

async function settleStrandedMaterial(materialId: string): Promise<void> {
  try {
    const mat = await db.material.findUnique({
      where: { id: materialId },
      select: { extractedText: true, storageKey: true, externalRef: true },
    });
    if (!mat) return;
    const hadPriorContent = mat.extractedText !== null || mat.storageKey !== null;
    const existingRef =
      mat.externalRef && typeof mat.externalRef === "object"
        ? (mat.externalRef as Record<string, unknown>)
        : null;
    const updatedRef =
      existingRef && existingRef.syncStatus === "SYNCING"
        ? ({ ...existingRef, syncStatus: "ERROR" } as Prisma.InputJsonValue)
        : undefined;

    await db.material.updateMany({
      where: { id: materialId, status: "PROCESSING" },
      data: {
        status: hadPriorContent ? "READY" : "FAILED",
        ...(updatedRef ? { externalRef: updatedRef } : {}),
      },
    });
  } catch {
    // Best-effort settlement
  }
}

/**
 * Executes scheduled Google Drive watch-channel renewal across all accounts
 * approaching expiration.
 */
export async function runScheduledWatchChannelRenewal(
  thresholdMs?: number
): Promise<{ checked: number; renewed: number; failed: number }> {
  return renewExpiringWatchChannels(thresholdMs);
}

/**
 * Prunes terminal `ProcessingJob` rows (`SUCCEEDED`, `FAILED`, `CANCELLED`) older
 * than `retentionDays` (default 30 days) to prevent unbounded database growth.
 */
export async function pruneCompletedProcessingJobs(
  retentionDays: number = 30
): Promise<{ deletedCount: number }> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const { count } = await db.processingJob.deleteMany({
    where: {
      status: { in: ["SUCCEEDED", "FAILED", "CANCELLED"] },
      completedAt: { lt: cutoff },
    },
  });
  return { deletedCount: count };
}

