import type { ProcessingJob } from "@prisma/client";
import { db } from "@/lib/db";
import { getStorageService } from "@/lib/services/storage";
import { LocalStorageService } from "@/lib/services/storage-local";
import { S3StorageService } from "@/lib/services/storage-s3";
import { getSpeechService } from "@/lib/services/speech";
import {
  extractAudioForTranscription,
  FfmpegNotAvailableError,
  MediaHasNoAudioStreamError,
} from "@/lib/services/media-ffmpeg";
import { extractMetadata } from "@/lib/metadata-extraction";
import { queueEmbeddingJob } from "@/lib/ingestion";
import {
  claimJob,
  completeJobWithin,
  failJob,
  isJobActive,
  registerJobContext,
} from "@/lib/processing-jobs";
import {
  hasProcessingJobQueueColumns,
  PROCESSING_JOB_BASE_SELECT,
} from "@/lib/schema-compat";
import {
  finalizeReservation,
  releaseReservation,
  reserveQuota,
} from "@/lib/billing/entitlements";
import {
  assertCostProtectionClear,
  estimateTranscriptionCostUsd,
  recordProviderCostEvent,
} from "@/lib/billing/cost-protection";

/**
 * Resolves raw audio bytes regardless of which storage backend is active.
 * Speech providers only ever see a Buffer — they never know or care
 * whether it came from local disk or S3, keeping them genuinely
 * swappable (spec §64).
 */
async function getAudioBuffer(storageKey: string): Promise<Buffer> {
  const storage = getStorageService();
  if (storage instanceof LocalStorageService) return storage.readFile(storageKey);
  if (storage instanceof S3StorageService) return storage.getObjectBuffer(storageKey);
  throw new Error("Unknown storage backend — cannot read audio bytes for transcription.");
}

/**
 * Runs a single TRANSCRIPTION job end to end: RUNNING → (real STT call) →
 * SUCCEEDED + Transcript/TranscriptSegment rows, or FAILED + a real error
 * message. Never writes a fake transcript — a misconfigured or failing
 * speech provider always surfaces as a failed job with an actionable
 * message, never as empty-but-successful output (spec §92).
 *
 * Called fire-and-forget from the /api/materials/[id]/transcribe route
 * (not awaited by the HTTP response) so the request returns immediately
 * and the client polls for status. This relies on the Node process
 * staying alive after the response is sent, which holds for `next dev`
 * and `next start` on a persistent server (Docker, a VM, etc.) but NOT
 * on request-scoped serverless platforms (e.g. Vercel functions, which
 * freeze the process once the response completes) — see
 * docs/ARCHITECTURE.md's Phase 4 notes for the production upgrade path
 * (a real queue: BullMQ+Redis, SQS, etc.) that removes this constraint.
 */
export async function runTranscriptionJob(jobId: string): Promise<void> {
  // Phase 9.4: every step — including the first two DB reads/writes — runs
  // inside this try, and the catch's own DB write (`failJob`) never
  // throws, so `void runTranscriptionJob(id)` at the call sites can never
  // turn a database blip into an unhandled promise rejection.
  let job: ProcessingJob | null = null;
  let completed = false;
  let reservationId: string | null = null;
  let topupReservationId: string | null = null;
  let reservedSeconds = 0;
  let topupSeconds = 0;
  let detectedDurationSeconds: number | null = null;
  let speechProviderName = process.env.SPEECH_PROVIDER ?? "unknown";
  const startedAtMs = Date.now();

  try {
    const hasQueueCols = await hasProcessingJobQueueColumns();
    job = (await db.processingJob.findUnique({
      where: { id: jobId },
      ...(hasQueueCols ? {} : { select: PROCESSING_JOB_BASE_SELECT }),
    })) as ProcessingJob | null;
    if (!job || job.type !== "TRANSCRIPTION" || !job.materialId) return;
    const jobMeta = (job.metadata as Record<string, unknown> | null) ?? null;
    reservationId =
      jobMeta && typeof jobMeta.reservationId === "string" ? jobMeta.reservationId : null;
    reservedSeconds =
      jobMeta && typeof jobMeta.reservedSeconds === "number" ? jobMeta.reservedSeconds : 0;
    registerJobContext?.(job);

    // Only one runner may execute a given job (see processing-jobs.ts).
    if (!(await claimJob(jobId))) return;

    const material = await db.material.findUnique({ where: { id: job.materialId } });
    if (!material || !material.storageKey) {
      throw new Error("Material or its stored file could not be found.");
    }

    const rawMediaBuffer = await getAudioBuffer(material.storageKey);
    const rawMimeType = material.mimeType ?? "audio/mpeg";
    let audioBuffer = rawMediaBuffer;
    let transcribeMimeType = rawMimeType;

    // Use LGPL FFmpeg when available to extract compact 16kHz mono MP3 audio from VIDEO
    // (or oversized >20 MB AUDIO files) before sending to Whisper/AssemblyAI.
    if (material.type === "VIDEO" || rawMediaBuffer.byteLength > 20 * 1024 * 1024) {
      try {
        const prepared = await extractAudioForTranscription(rawMediaBuffer, rawMimeType);
        audioBuffer = prepared.audioBuffer;
        transcribeMimeType = prepared.mimeType;
      } catch (prepErr) {
        if (prepErr instanceof MediaHasNoAudioStreamError) {
          throw prepErr;
        }
        if (!(prepErr instanceof FfmpegNotAvailableError)) {
          console.warn("[transcription] ffmpeg preprocessing failed, falling back to original stream", {
            materialId: material.id,
            error: prepErr instanceof Error ? prepErr.message : String(prepErr),
          });
        }
      }
    }

    // Worker-side kill-switch check ensures already-queued jobs respect emergency pauses
    await assertCostProtectionClear({
      userId: job.userId,
      controlKey: "EMERGENCY_DISABLE_TRANSCRIPTION",
      operation: "transcription-worker",
    });

    // If upload duration was unknown at queue time (e.g. >25MB S3 uploads falling back to 60s),
    // inspect container duration before calling external STT and top up the reservation so
    // long audio cannot consume hours on a minimal hold.
    let knownDuration =
      typeof material.durationSeconds === "number" && material.durationSeconds > 0
        ? Math.round(material.durationSeconds)
        : null;
    if (knownDuration === null) {
      const probed = await extractMetadata(material.type, rawMediaBuffer).catch(() => ({
        durationSeconds: undefined,
      }));
      if (typeof probed.durationSeconds === "number" && probed.durationSeconds > 0) {
        knownDuration = Math.round(probed.durationSeconds);
        detectedDurationSeconds = knownDuration;
      }
    }
    const dbAny = db as unknown as {
      $transaction?: unknown;
      entitlementBucket?: { findMany?: unknown };
    };
    if (
      knownDuration !== null &&
      reservationId &&
      knownDuration > reservedSeconds &&
      typeof dbAny.$transaction === "function" &&
      typeof dbAny.entitlementBucket?.findMany === "function"
    ) {
      const extraNeeded = knownDuration - reservedSeconds;
      const topup = await reserveQuota({
        userId: job.userId,
        resourceType: "TRANSCRIPTION_SECONDS",
        quantity: extraNeeded,
        operationId: `transcribe-topup:${jobId}`,
        ttlMs: 20 * 60 * 1000,
      });
      topupReservationId = topup.id;
      topupSeconds = extraNeeded;
    }

    const speech = getSpeechService();
    const result = await speech.transcribe({
      audioBuffer,
      mimeType: transcribeMimeType,
    });

    if (!(await isJobActive(jobId, material.id))) {
      if (reservationId) {
        await releaseReservation({
          reservationId,
          reason: "Transcription job became inactive before commit",
        }).catch(() => undefined);
      }
      if (topupReservationId) {
        await releaseReservation({
          reservationId: topupReservationId,
          reason: "Transcription job became inactive before commit",
        }).catch(() => undefined);
      }
      return;
    }

    const maxSegmentEnd = result.segments.reduce(
      (max, s) => (typeof s.endSeconds === "number" && s.endSeconds > max ? s.endSeconds : max),
      0
    );
    const actualSeconds =
      typeof material.durationSeconds === "number" && material.durationSeconds > 0
        ? Math.max(1, Math.round(material.durationSeconds))
        : detectedDurationSeconds !== null
          ? Math.max(1, detectedDurationSeconds)
          : Math.max(1, Math.round(maxSegmentEnd || reservedSeconds || 60));

    await db.$transaction(async (tx) => {
      if (!(await completeJobWithin(tx, jobId, material.id))) return;
      completed = true;

      const transcript = await tx.transcript.upsert({
        where: { materialId: material.id },
        create: {
          materialId: material.id,
          topicId: material.topicId,
          language: result.language,
          status: "READY",
          provider: process.env.SPEECH_PROVIDER ?? "unknown",
          fullText: result.segments.map((s) => s.text).join(" "),
        },
        update: {
          language: result.language,
          status: "READY",
          provider: process.env.SPEECH_PROVIDER ?? "unknown",
          fullText: result.segments.map((s) => s.text).join(" "),
        },
      });

      // Re-running transcription (e.g. after a failure) replaces segments
      // wholesale rather than trying to diff/merge them.
      await tx.transcriptSegment.deleteMany({ where: { transcriptId: transcript.id } });
      if (result.segments.length > 0) {
        await tx.transcriptSegment.createMany({
          data: result.segments.map((s, i) => ({
            transcriptId: transcript.id,
            startSeconds: s.startSeconds,
            endSeconds: s.endSeconds,
            text: s.text,
            speakerLabel: s.speakerLabel ?? null,
            order: i,
          })),
        });
      }
    });

    if (completed) {
      const estCost = estimateTranscriptionCostUsd({
        provider: speechProviderName,
        audioSeconds: actualSeconds,
      });
      if (reservationId) {
        const primaryActual =
          reservedSeconds > 0 ? Math.min(reservedSeconds, actualSeconds) : actualSeconds;
        await finalizeReservation({
          reservationId,
          actualQuantity: primaryActual,
          provider: speechProviderName,
          estimatedCostUsd: estCost,
        }).catch(() => undefined);
      }
      if (topupReservationId) {
        const remainingActual = Math.max(0, actualSeconds - reservedSeconds);
        await finalizeReservation({
          reservationId: topupReservationId,
          actualQuantity: Math.min(topupSeconds, remainingActual),
          provider: speechProviderName,
          estimatedCostUsd: 0,
        }).catch(() => undefined);
      }
      await recordProviderCostEvent({
        userId: job.userId,
        resourceType: "TRANSCRIPTION_SECONDS",
        operation: "transcription",
        provider: speechProviderName,
        jobId: job.id,
        reservationId,
        audioSeconds: actualSeconds,
        durationMs: Date.now() - startedAtMs,
        success: true,
        estimatedCostUsd: estCost,
      }).catch(() => undefined);
    }
  } catch (err) {
    // ServiceNotConfiguredError messages are already actionable and
    // user-safe, so every error type takes the same path here.
    await failJob(jobId, "TRANSCRIPTION", err, "Transcription failed for an unknown reason.");

    if (reservationId) {
      await releaseReservation({
        reservationId,
        reason: err instanceof Error ? err.message : "Transcription failed",
      }).catch(() => undefined);
    }
    if (topupReservationId) {
      await releaseReservation({
        reservationId: topupReservationId,
        reason: err instanceof Error ? err.message : "Transcription failed",
      }).catch(() => undefined);
    }
    if (job?.userId) {
      await recordProviderCostEvent({
        userId: job.userId,
        resourceType: "TRANSCRIPTION_SECONDS",
        operation: "transcription",
        provider: speechProviderName,
        jobId,
        reservationId,
        durationMs: Date.now() - startedAtMs,
        success: false,
        estimatedCostUsd: 0,
        errorCategory: err instanceof Error ? err.name : "unknown",
      }).catch(() => undefined);
    }

    if (job?.materialId) {
      // A failed (re-)run must not demote a transcript that is already
      // READY and usable — only a not-yet-usable one is marked FAILED.
      await db.transcript
        .updateMany({ where: { materialId: job.materialId, status: { not: "READY" } }, data: { status: "FAILED" } })
        .catch(() => { });
    }
    return;
  }

  // Phase 5 integration point: a successful transcript is real,
  // chunkable text, so kick off indexing right away rather than making
  // the user take a separate action. Deliberately OUTSIDE the try above
  // (Phase 9.4): the transcript is already committed and the job already
  // SUCCEEDED, so a failure to *queue indexing* must not be reported as a
  // failed transcription — queueEmbeddingJob is best-effort and logs its
  // own failure. Same fire-and-forget execution model (and same
  // serverless caveat) as this function itself — see runEmbeddingJob's
  // doc comment. If no EmbeddingService is configured, that job will
  // honestly end up FAILED with a real configuration error rather than
  // silently doing nothing — the Topic's AI Chat tab surfaces that so it
  // isn't a silent gap.
  if (job?.materialId && completed) await queueEmbeddingJob(job.userId, job.materialId);
}
