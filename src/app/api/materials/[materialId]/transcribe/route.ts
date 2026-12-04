import { NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { getSessionUser, getAccessibleMaterial, NotAuthorizedError } from "@/lib/access";
import { runTranscriptionJob } from "@/lib/transcription";
import { jsonError, UNAUTHORIZED, NOT_FOUND, FORBIDDEN } from "@/lib/api-response";
import { createJobIfNoneActive } from "@/lib/processing-jobs";
import { dispatchProcessingJob } from "@/lib/queue/dispatcher";
import { rateLimit } from "@/lib/rate-limit";
import * as recordingUsage from "@/lib/recording-usage";
import {
  EntitlementQuotaExceededError,
  releaseReservation,
} from "@/lib/billing/entitlements";
import type { QuotaReservation } from "@prisma/client";
import {
  assertCostProtectionClear,
  CostAnomalyThrottleError,
  EmergencyControlActiveError,
} from "@/lib/billing/cost-protection";
import { getUserPlanLimits } from "@/lib/plans";

/**
 * Phase 9.4 — every successful call here is a separate, billed
 * speech-to-text run, and (unlike chat/flashcards/quizzes) this route had
 * no per-user throttle at all: a finished transcript could be re-requested
 * without limit. Short-window abuse guard only, same role as the other
 * rateLimit() call sites; generous enough for normal use (transcribe a
 * handful of recordings back to back).
 */
const TRANSCRIBE_RATE_LIMIT = { limit: 10, windowSeconds: 10 * 60 };

export async function POST(_req: Request, props: { params: Promise<{ materialId: string }> }) {
  const params = await props.params;
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const { success: withinRateLimit } = await rateLimit(`transcribe:${user.id}`, TRANSCRIBE_RATE_LIMIT);
  if (!withinRateLimit) {
    return jsonError("You're starting transcriptions too quickly. Please wait a few minutes and try again.", 429, {
      code: "TRANSCRIBE_RATE_LIMITED",
    });
  }

  try {
    const material = await getAccessibleMaterial(params.materialId, user.id);
    if (!material) return NOT_FOUND();

    if (material.type !== "AUDIO" && material.type !== "VIDEO") {
      return jsonError("Only audio and video materials can be transcribed.", 400);
    }
    if (material.status !== "READY") {
      return jsonError("This file isn't finished uploading yet.", 409);
    }

    await assertCostProtectionClear({
      userId: user.id,
      controlKey: "EMERGENCY_DISABLE_TRANSCRIPTION",
      operation: "transcription",
    });

    const requiredSeconds =
      typeof material.durationSeconds === "number" && material.durationSeconds > 0
        ? Math.max(1, Math.round(material.durationSeconds))
        : 60;

    const operationId = `transcribe:${material.id}:${nanoid(12)}`;
    let reservation: QuotaReservation | null = null;

    let reserveRecordingFn: typeof recordingUsage.reserveRecordingSecondsOrThrow | undefined;
    try {
      reserveRecordingFn =
        typeof recordingUsage.reserveRecordingSecondsOrThrow === "function"
          ? recordingUsage.reserveRecordingSecondsOrThrow
          : undefined;
    } catch {
      reserveRecordingFn = undefined;
    }

    if (reserveRecordingFn) {
      reservation = await reserveRecordingFn({
        userId: user.id,
        requiredSeconds,
        operationId,
        ttlMs: 50 * 60 * 1000,
      });
    } else {
      const usage = await recordingUsage.getRecordingUsage(user.id);
      if (
        usage.remainingSeconds <= 0 ||
        (typeof material.durationSeconds === "number" &&
          material.durationSeconds > usage.remainingSeconds)
      ) {
        return jsonError(
          "You've used all of your transcription minutes for this billing period. Purchase a transcription pack or upgrade your plan.",
          429,
          { code: "RECORDING_QUOTA_EXCEEDED" }
        );
      }
    }

    // Atomic check-and-create (Phase 9.4): a double click or a client retry
    // after a network timeout gets back the SAME job instead of starting a
    // second, separately billed transcription.
    const { job, created } = await createJobIfNoneActive({
      userId: user.id,
      materialId: material.id,
      type: "TRANSCRIPTION",
      ...(material.groupId ? { verifyActorMembership: true } : {}),
    });
    if (!created || !job) {
      if (reservation) {
        await releaseReservation({
          reservationId: reservation.id,
          reason: "Duplicate transcription request coalesced into existing active job.",
        }).catch(() => undefined);
      }
      return NextResponse.json({ job });
    }

    if (reservation && typeof (db.processingJob as { update?: unknown })?.update === "function") {
      await db.processingJob
        .update({
          where: { id: job.id },
          data: { metadata: { reservationId: reservation.id, operationId, reservedSeconds: requiredSeconds } },
        })
        .catch(() => undefined);
      if (typeof (db.quotaReservation as { update?: unknown })?.update === "function") {
        await db.quotaReservation
          .update({
            where: { id: reservation.id },
            data: { jobId: job.id },
          })
          .catch(() => undefined);
      }
    }

    const planLimits = await getUserPlanLimits(user.id).catch(() => null);
    const priority =
      planLimits?.priorityProcessing === "PRIORITY"
        ? 1
        : planLimits?.priorityProcessing === "STANDARD"
          ? 5
          : 10;

    void dispatchProcessingJob(job.id, "TRANSCRIPTION", {
      priority,
      inProcessRunner: runTranscriptionJob,
    });

    return NextResponse.json({ job }, { status: 202 });
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    if (err instanceof EmergencyControlActiveError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof CostAnomalyThrottleError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof EntitlementQuotaExceededError) {
      return jsonError(
        "You've used all of your available transcription minutes. Purchase a transcription pack or upgrade your plan.",
        429,
        {
          code: "RECORDING_QUOTA_EXCEEDED",
          resourceType: err.resourceType,
          availableSeconds: err.available,
          requiredSeconds: err.required,
          plan: err.canonicalPlan,
        }
      );
    }
    throw err;
  }
}
