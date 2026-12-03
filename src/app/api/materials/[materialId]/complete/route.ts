import { NextResponse } from "next/server";
import type { Material, PlanTier, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getSessionUser, lockGroupMemberForShare } from "@/lib/access";
import { getStorageService } from "@/lib/services/storage";
import { deleteStorageObjectSafely } from "@/lib/services/storage-cleanup";
import { LocalStorageService } from "@/lib/services/storage-local";
import { S3StorageService } from "@/lib/services/storage-s3";
import { getStorageUsage } from "@/lib/storage-usage";
import { extractMetadata } from "@/lib/metadata-extraction";
import { validateUploadedBytesSignature } from "@/lib/file-signature";
import { queueDocumentExtractionIfNeeded } from "@/lib/document-extraction";
import { UNAUTHORIZED, NOT_FOUND, FORBIDDEN, jsonError, logServerError } from "@/lib/api-response";
import { ActivityAction, createActivityLog } from "@/lib/activity";
import {
  getPlanLimits,
  resolveEffectivePlanTier as resolveSharedEffectivePlanTier,
  type PlanLimits,
} from "@/lib/plans";
import { attachServerTiming, createPhaseTimer } from "@/lib/observability/perf";
import { finalizeReservation, releaseReservation } from "@/lib/billing/entitlements";

function resolveEffectivePlanTier(
  subscription:
    | {
        plan?: PlanTier | string | null;
        status?: string | null;
        cancelAtPeriodEnd?: boolean | null;
        currentPeriodEnd?: Date | string | null;
        graceUntil?: Date | string | null;
      }
    | null
    | undefined
): PlanTier {
  return resolveSharedEffectivePlanTier(subscription);
}

async function verifyMaterialAndScopeActiveInClient(
  client: unknown,
  material: Material,
  userId: string
): Promise<{ ok: true } | { ok: false; status: 403 | 404; message: string }> {
  const raw = client as {
    $queryRaw?: <T>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
    group?: { findFirst?: (args: unknown) => Promise<{ id: string; deletedAt?: Date | null } | null> };
    groupMember?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    topic?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    chapter?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    subject?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    material?: { findUnique?: (args: unknown) => Promise<{ deletedAt?: Date | null } | null> };
  };

  if (material.groupId) {
    if (typeof raw.$queryRaw === "function") {
      const rows = await raw.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
        SELECT id, "deletedAt" FROM "Group" WHERE id = ${material.groupId} FOR SHARE
      `;
      if (!rows[0] || rows[0].deletedAt !== null) {
        return { ok: false, status: 404, message: "Not found" };
      }
      const member = await lockGroupMemberForShare(
        raw as unknown as Prisma.TransactionClient,
        material.groupId,
        userId
      );
      if (!member) {
        return { ok: false, status: 403, message: "Forbidden" };
      }
    } else {
      const [activeGroup, member] = await Promise.all([
        typeof raw.group?.findFirst === "function"
          ? raw.group.findFirst({
              where: { id: material.groupId, deletedAt: null },
              select: { id: true, deletedAt: true },
            })
          : Promise.resolve({ id: material.groupId, deletedAt: null }),
        typeof raw.groupMember?.findFirst === "function"
          ? raw.groupMember.findFirst({
              where: { groupId: material.groupId, userId, group: { deletedAt: null } },
              select: { id: true },
            })
          : Promise.resolve({ id: "assumed" }),
      ]);
      if (!activeGroup || activeGroup.deletedAt != null) {
        return { ok: false, status: 404, message: "Not found" };
      }
      if (!member) {
        return { ok: false, status: 403, message: "Forbidden" };
      }
    }
  }

  const [activeTopic, activeChapter, activeSubject, currentMaterial] = await Promise.all([
    material.topicId && typeof raw.topic?.findFirst === "function"
      ? raw.topic.findFirst({ where: { id: material.topicId, deletedAt: null }, select: { id: true } })
      : Promise.resolve(undefined),
    material.chapterId && typeof raw.chapter?.findFirst === "function"
      ? raw.chapter.findFirst({ where: { id: material.chapterId, deletedAt: null }, select: { id: true } })
      : Promise.resolve(undefined),
    material.subjectId && typeof raw.subject?.findFirst === "function"
      ? raw.subject.findFirst({ where: { id: material.subjectId, deletedAt: null }, select: { id: true } })
      : Promise.resolve(undefined),
    typeof raw.material?.findUnique === "function"
      ? raw.material.findUnique({ where: { id: material.id }, select: { deletedAt: true } })
      : Promise.resolve(undefined),
  ]);

  if (material.topicId && activeTopic === null) return { ok: false, status: 404, message: "Not found" };
  if (material.chapterId && activeChapter === null) return { ok: false, status: 404, message: "Not found" };
  if (material.subjectId && activeSubject === null) return { ok: false, status: 404, message: "Not found" };
  if (currentMaterial !== undefined && (!currentMaterial || currentMaterial.deletedAt != null)) {
    return { ok: false, status: 404, message: "Not found" };
  }

  return { ok: true };
}

async function settleUploadAtomicallyWithQuota(
  userId: string,
  material: Material,
  sizeBytes: number,
  data: Prisma.MaterialUpdateManyMutationInput & { status: "READY" },
  fallbackRemainingBytes: number
): Promise<
  | { rejected: true; message: string; status: number }
  | { rejected: false; material: Material; won: boolean }
> {
  const dbWithTx = db as unknown as {
    $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  };
  if (typeof dbWithTx.$transaction !== "function") {
    const scopeCheck = await verifyMaterialAndScopeActiveInClient(db, material, userId);
    if (!scopeCheck.ok) {
      await db.material
        .updateMany({ where: { id: material.id, status: "UPLOADING" }, data: { status: "FAILED" } })
        .catch(() => undefined);
      return { rejected: true, message: scopeCheck.message, status: scopeCheck.status };
    }
    if (sizeBytes > fallbackRemainingBytes) {
      return { rejected: true, message: "This would exceed your plan's storage limit.", status: 413 };
    }
    const res = await settleUpload(material.id, data);
    return { rejected: false, ...res };
  }

  return dbWithTx.$transaction(async (tx) => {
    const rawTx = tx as unknown as {
      $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
      subscription?: {
        findUnique?: (args: unknown) => Promise<{ plan?: string | null; status?: string | null } | null>;
      };
      material: {
        aggregate?: (args: unknown) => Promise<{ _sum?: { sizeBytes?: number | null } }>;
        updateMany: (args: unknown) => Promise<{ count: number }>;
        findUniqueOrThrow: (args: unknown) => Promise<Material>;
      };
    };

    const scopeCheck = await verifyMaterialAndScopeActiveInClient(tx, material, userId);
    if (!scopeCheck.ok) {
      await rawTx.material.updateMany({
        where: { id: material.id, status: "UPLOADING" },
        data: { status: "FAILED" },
      });
      return {
        rejected: true as const,
        message: scopeCheck.message,
        status: scopeCheck.status,
      };
    }

    if (typeof rawTx.$executeRaw === "function") {
      await rawTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`quota:storage:${userId}`}, 0))`;
    }

    if (
      typeof rawTx.subscription?.findUnique === "function" &&
      typeof rawTx.material?.aggregate === "function"
    ) {
      const [subscription, aggregate] = await Promise.all([
        rawTx.subscription.findUnique({
          where: { userId },
          select: { plan: true, status: true, cancelAtPeriodEnd: true, currentPeriodEnd: true, graceUntil: true },
        }),
        rawTx.material.aggregate({
          where: {
            ownerId: userId,
            deletedAt: null,
            id: { not: material.id },
          },
          _sum: { sizeBytes: true },
        }),
      ]);
      const plan = getPlanLimits(resolveEffectivePlanTier(subscription));
      const usedBytes = aggregate._sum?.sizeBytes ?? 0;
      if (usedBytes + sizeBytes > plan.storageBytes) {
        await rawTx.material.updateMany({
          where: { id: material.id, status: "UPLOADING" },
          data: { status: "FAILED" },
        });
        return {
          rejected: true as const,
          message: "This would exceed your plan's storage limit.",
          status: 413,
        };
      }
    } else if (sizeBytes > fallbackRemainingBytes) {
      await rawTx.material.updateMany({
        where: { id: material.id, status: "UPLOADING" },
        data: { status: "FAILED" },
      });
      return {
        rejected: true as const,
        message: "This would exceed your plan's storage limit.",
        status: 413,
      };
    }

    const { count } = await rawTx.material.updateMany({
      where: { id: material.id, status: "UPLOADING" },
      data,
    });
    const updated = await rawTx.material.findUniqueOrThrow({ where: { id: material.id } });
    return { rejected: false as const, material: updated, won: count === 1 };
  });
}

/** Logs "material.added" once a group Material actually reaches READY (not on FAILED). */
async function logMaterialAddedIfGroup(
  material: { id: string; groupId: string | null; title: string },
  userId: string,
) {
  if (!material.groupId) return;
  await createActivityLog(db, {
    groupId: material.groupId,
    userId,
    action: ActivityAction.MATERIAL_ADDED,
    targetType: "material",
    targetId: material.id,
    metadata: { targetName: material.title },
  });
}

/**
 * Moves a material UPLOADING → READY (or FAILED) exactly once.
 */
async function settleUpload(
  materialId: string,
  data: Prisma.MaterialUpdateManyMutationInput & { status: "READY" | "FAILED" }
): Promise<{ material: Material; won: boolean }> {
  const { count } = await db.material.updateMany({ where: { id: materialId, status: "UPLOADING" }, data });
  const material = await db.material.findUniqueOrThrow({ where: { id: materialId } });
  return { material, won: count === 1 };
}

export async function POST(_req: Request, props: { params: Promise<{ materialId: string }> }) {
  const params = await props.params;
  const perf = createPhaseTimer("materials.complete");
  const user = await perf.measure("auth", () => getSessionUser());
  if (!user) return UNAUTHORIZED();

  const requestBody = await _req.json().catch(() => null);
  const rawDuration =
    requestBody && typeof requestBody === "object"
      ? (requestBody as { durationSeconds?: unknown }).durationSeconds
      : undefined;
  const clientDurationSeconds =
    typeof rawDuration === "number" &&
    Number.isFinite(rawDuration) &&
    rawDuration >= 0 &&
    rawDuration <= 24 * 60 * 60
      ? Math.round(rawDuration)
      : undefined;

  const material = await perf.measure("material_lookup", () =>
    db.material.findUnique({ where: { id: params.materialId } })
  );

  if (!material) return NOT_FOUND();
  if (material.ownerId !== user.id) return FORBIDDEN();
  if (material.deletedAt != null) {
    // Material (or its parent group) was soft-deleted while the presigned upload was in flight.
    // Clean up any orphaned uploaded object and fail closed with 404.
    if (material.status === "UPLOADING") {
      await db.material
        .updateMany({ where: { id: material.id, status: "UPLOADING" }, data: { status: "FAILED" } })
        .catch(() => undefined);
      await releaseReservation({
        operationId: `material-upload:${material.id}`,
        reason: "Material deleted during upload completion",
      }).catch(() => undefined);
    }
    if (material.storageKey) {
      await perf.measure("orphan_cleanup", () =>
        deleteStorageObjectSafely(material.storageKey!, {
          route: "materials/[materialId]/complete",
          op: "cleanup-deleted-material-upload",
          materialId: material.id,
          userId: user.id,
        })
      );
    }
    perf.emit({ status: 404, outcome: "deleted" });
    return NOT_FOUND();
  }
  if (material.status !== "UPLOADING") {
    // Already completed — return success idempotently rather than erroring,
    // since a flaky network can cause the client to retry this call.
    perf.emit({ status: 200, outcome: "idempotent", materialType: material.type });
    return attachServerTiming(NextResponse.json({ material }), perf);
  }
  if (!material.storageKey) return jsonError("No upload was started for this material.", 409);

  const storage = getStorageService();

  // The local backend already has the bytes on disk (written by
  // /api/storage/upload). Synchronous inspection runs only for media/images;
  // PDF pageCount is persisted authoritatively by DOCUMENT_EXTRACTION.
  if (storage instanceof LocalStorageService) {
    try {
      const [stats, usageResult] = await Promise.all([
        perf.measure("local_stat", () => storage.readFileStats(material.storageKey!)),
        perf.measure("quota_precheck", () => getStorageUsage(user.id)),
      ]);

      const localRejection =
        stats.size === 0
          ? { message: "The uploaded file is empty.", status: 400 }
          : stats.size > usageResult.plan.maxFileSizeBytes
            ? {
                message: `File exceeds your plan's ${Math.round(
                  usageResult.plan.maxFileSizeBytes / (1024 * 1024)
                )}MB per-file limit.`,
                status: 413,
              }
            : stats.size > usageResult.remainingBytes
              ? { message: "This would exceed your plan's storage limit.", status: 413 }
              : null;

      if (localRejection) {
        await settleUpload(material.id, { status: "FAILED" });
        await releaseReservation({
          operationId: `material-upload:${material.id}`,
          reason: localRejection.message,
        }).catch(() => undefined);
        await deleteStorageObjectSafely(material.storageKey, {
          route: "materials/[materialId]/complete",
          op: "cleanup-local-rejected-upload",
          materialId: material.id,
          userId: user.id,
          storageService: storage,
        });
        perf.emit({ status: localRejection.status, outcome: "rejected_local", materialType: material.type });
        return jsonError(localRejection.message, localRejection.status);
      }

      const shouldInspectLocalMetadata =
        material.type === "AUDIO" || material.type === "VIDEO" || material.type === "IMAGE";
      let metadata: Awaited<ReturnType<typeof extractMetadata>> = {};
      if (shouldInspectLocalMetadata) {
        metadata = await perf.measure("metadata_parse", async () => {
          const buffer = await storage.readFile(material.storageKey!);
          if (Buffer.isBuffer(buffer) && buffer.byteLength > 0 && material.mimeType) {
            const sig = await validateUploadedBytesSignature({
              buffer,
              mimeType: material.mimeType,
              filename: material.originalFilename,
              isFullBuffer: true,
            });
            if (!sig.valid) {
              throw new Error(sig.userMessage ?? "Uploaded file contents do not match the declared file type.");
            }
          }
          return extractMetadata(material.type, buffer);
        });
      } else if (typeof storage.readFile === "function" && material.mimeType) {
        const headerSlice = await storage.readFile(material.storageKey!, { start: 0, end: 8191 }).catch(() => null);
        if (Buffer.isBuffer(headerSlice) && headerSlice.byteLength > 0) {
          const sig = await validateUploadedBytesSignature({
            buffer: headerSlice,
            mimeType: material.mimeType,
            filename: material.originalFilename,
            isFullBuffer: false,
          });
          if (!sig.valid) {
            await settleUpload(material.id, { status: "FAILED" });
            await releaseReservation({
              operationId: `material-upload:${material.id}`,
              reason: "Uploaded file signature mismatch (local)",
            }).catch(() => undefined);
            await deleteStorageObjectSafely(material.storageKey, {
              route: "materials/[materialId]/complete",
              op: "cleanup-local-signature-mismatch",
              materialId: material.id,
              userId: user.id,
              storageService: storage,
            });
            return jsonError(sig.userMessage ?? "Uploaded file contents do not match the declared format.", 415, {
              code: "FILE_SIGNATURE_MISMATCH",
            });
          }
        }
      }

      const outcome = await perf.measure("tx_settle", () =>
        settleUploadAtomicallyWithQuota(
          user.id,
          material,
          stats.size,
          {
            status: "READY",
            sizeBytes: stats.size,
            durationSeconds: metadata.durationSeconds ?? clientDurationSeconds ?? null,
            ...(metadata.extractionError
              ? { metadata: { extractionError: metadata.extractionError } }
              : metadata.pageCount !== undefined ||
                  metadata.width !== undefined ||
                  metadata.height !== undefined
                ? { metadata: { pageCount: metadata.pageCount, width: metadata.width, height: metadata.height } }
                : {}),
          },
          usageResult.remainingBytes
        )
      );

      if (outcome.rejected) {
        await releaseReservation({
          operationId: `material-upload:${material.id}`,
          reason: outcome.message,
        }).catch(() => undefined);
        await deleteStorageObjectSafely(material.storageKey, {
          route: "materials/[materialId]/complete",
          op: "cleanup-local-aborted-upload",
          materialId: material.id,
          userId: user.id,
          storageService: storage,
        });
        perf.emit({ status: outcome.status, outcome: "tx_rejected_local", materialType: material.type });
        if (outcome.status === 404) return NOT_FOUND();
        if (outcome.status === 403) return FORBIDDEN();
        return jsonError(outcome.message, outcome.status);
      }

      const { material: updated, won } = outcome;
      if (won) {
        await finalizeReservation({
          operationId: `material-upload:${material.id}`,
          actualQuantity: 1,
        }).catch(() => undefined);
        await perf.measure("activity_log", () => logMaterialAddedIfGroup(updated, user.id));
        void queueDocumentExtractionIfNeeded(updated, user.id);
      }
      perf.emit({
        status: 200,
        backend: "local",
        materialType: updated.type,
        sizeBytes: stats.size,
        won,
      });
      return attachServerTiming(NextResponse.json({ material: updated }), perf);
    } catch {
      const { material: updated } = await settleUpload(material.id, { status: "FAILED" });
      await releaseReservation({
        operationId: `material-upload:${material.id}`,
        reason: "Local upload completion failed",
      }).catch(() => undefined);
      await deleteStorageObjectSafely(material.storageKey, {
        route: "materials/[materialId]/complete",
        op: "cleanup-local-failed-upload",
        materialId: material.id,
        userId: user.id,
        storageService: storage,
      });
      perf.emit({ status: 422, backend: "local", outcome: "error", materialType: material.type });
      return NextResponse.json({ material: updated }, { status: 422 });
    }
  }

  // S3-style backend.
  if (storage instanceof S3StorageService) {
    let head: { sizeBytes: number } | null = null;
    let plan: PlanLimits;
    let remainingBytes: number = 0;

    try {
      const [headResult, usageResult] = await Promise.all([
        perf.measure("r2_head", () => storage.headObject(material.storageKey!)),
        perf.measure("quota_precheck", () => getStorageUsage(user.id)),
      ]);
      head = headResult;
      plan = usageResult.plan;
      remainingBytes = usageResult.remainingBytes;
    } catch (err) {
      logServerError({ route: "materials/[id]/complete", op: "head-object", userId: user.id }, err);
      perf.emit({ status: 503, backend: "s3", outcome: "head_unavailable", materialType: material.type });
      return jsonError("We couldn't verify your upload right now. Please try again in a moment.", 503, {
        code: "UPLOAD_VERIFY_UNAVAILABLE",
      });
    }

    if (!head) {
      perf.emit({ status: 409, backend: "s3", outcome: "not_found", materialType: material.type });
      return jsonError("We couldn't find the uploaded file. Please upload it again.", 409, {
        code: "UPLOAD_NOT_FOUND",
      });
    }

    const rejection =
      head.sizeBytes === 0
        ? { message: "The uploaded file is empty.", status: 400 }
        : head.sizeBytes > plan.maxFileSizeBytes
          ? {
              message: `File exceeds your plan's ${Math.round(plan.maxFileSizeBytes / (1024 * 1024))}MB per-file limit.`,
              status: 413,
            }
          : head.sizeBytes > remainingBytes
            ? { message: "This would exceed your plan's storage limit.", status: 413 }
            : null;

    if (rejection) {
      await settleUpload(material.id, { status: "FAILED" });
      await releaseReservation({
        operationId: `material-upload:${material.id}`,
        reason: rejection.message,
      }).catch(() => undefined);
      await deleteStorageObjectSafely(material.storageKey, {
        route: "materials/[materialId]/complete",
        op: "cleanup-s3-rejected-upload",
        materialId: material.id,
        userId: user.id,
        storageService: storage,
      });
      perf.emit({ status: rejection.status, backend: "s3", outcome: "rejected", materialType: material.type });
      return jsonError(rejection.message, rejection.status);
    }

    // Header magic-byte validation for direct presigned S3 uploads (reads <= 8 KB range).
    if (
      typeof (storage as { getObjectRange?: unknown }).getObjectRange === "function" &&
      material.mimeType
    ) {
      try {
        const headerSlice = await perf.measure("r2_header_check", () =>
          storage.getObjectRange(material.storageKey!, { start: 0, end: 8191 })
        );
        if (Buffer.isBuffer(headerSlice) && headerSlice.byteLength > 0) {
          const sig = await validateUploadedBytesSignature({
            buffer: headerSlice,
            mimeType: material.mimeType,
            filename: material.originalFilename,
            isFullBuffer: false,
          });
          if (!sig.valid) {
            await settleUpload(material.id, { status: "FAILED" });
            await releaseReservation({
              operationId: `material-upload:${material.id}`,
              reason: "Uploaded file signature mismatch (S3)",
            }).catch(() => undefined);
            await deleteStorageObjectSafely(material.storageKey, {
              route: "materials/[materialId]/complete",
              op: "cleanup-s3-signature-mismatch",
              materialId: material.id,
              userId: user.id,
              storageService: storage,
            });
            perf.emit({ status: 415, backend: "s3", outcome: "signature_mismatch", materialType: material.type });
            return jsonError(sig.userMessage ?? "Uploaded file contents do not match the declared format.", 415, {
              code: "FILE_SIGNATURE_MISMATCH",
            });
          }
        }
      } catch {
        // Non-fatal if storage range read isn't supported; extraction validates full buffer later.
      }
    }

    // Never download/parse PDFs synchronously here: DOCUMENT_EXTRACTION
    // performs authoritative pdfjs-dist extraction and persists `pageCount`
    // once in the background worker without duplicating full-object transfers.
    let s3DurationSeconds: number | undefined = clientDurationSeconds;
    let s3Metadata: Prisma.InputJsonValue | undefined = undefined;
    if (
      typeof (storage as { getObjectBuffer?: unknown }).getObjectBuffer === "function" &&
      head.sizeBytes <= 25 * 1024 * 1024 &&
      (material.type === "AUDIO" ||
        material.type === "VIDEO" ||
        material.type === "IMAGE")
    ) {
      try {
        const buffer = await perf.measure("r2_get", () =>
          storage.getObjectBuffer(material.storageKey!)
        );
        const extracted = await perf.measure("metadata_parse", () =>
          extractMetadata(material.type, buffer)
        );
        if (typeof extracted.durationSeconds === "number" && Number.isFinite(extracted.durationSeconds)) {
          s3DurationSeconds = extracted.durationSeconds;
        }
        if (extracted.extractionError) {
          s3Metadata = { extractionError: extracted.extractionError };
        } else if (
          extracted.pageCount !== undefined ||
          extracted.width !== undefined ||
          extracted.height !== undefined
        ) {
          s3Metadata = {
            pageCount: extracted.pageCount,
            width: extracted.width,
            height: extracted.height,
          };
        }
      } catch {
        // Best-effort metadata inspection for S3 uploads; upload size is already verified by headObject.
      }
    }

    const outcome = await perf.measure("tx_settle", () =>
      settleUploadAtomicallyWithQuota(
        user.id,
        material,
        head.sizeBytes,
        {
          status: "READY",
          sizeBytes: head.sizeBytes,
          ...(s3DurationSeconds !== undefined ? { durationSeconds: s3DurationSeconds } : {}),
          ...(s3Metadata !== undefined ? { metadata: s3Metadata } : {}),
        },
        remainingBytes
      )
    );

    if (outcome.rejected) {
      await releaseReservation({
        operationId: `material-upload:${material.id}`,
        reason: outcome.message,
      }).catch(() => undefined);
      await deleteStorageObjectSafely(material.storageKey, {
        route: "materials/[materialId]/complete",
        op: "cleanup-s3-aborted-upload",
        materialId: material.id,
        userId: user.id,
        storageService: storage,
      });
      perf.emit({ status: outcome.status, backend: "s3", outcome: "tx_rejected", materialType: material.type });
      if (outcome.status === 404) return NOT_FOUND();
      if (outcome.status === 403) return FORBIDDEN();
      return jsonError(outcome.message, outcome.status);
    }

    const { material: updated, won } = outcome;

    if (won) {
      await finalizeReservation({
        operationId: `material-upload:${material.id}`,
        actualQuantity: 1,
      }).catch(() => undefined);
      await perf.measure("activity_log", () => logMaterialAddedIfGroup(updated, user.id));
      void queueDocumentExtractionIfNeeded(updated, user.id);
    }

    perf.emit({
      status: 200,
      backend: "s3",
      materialType: updated.type,
      sizeBytes: head.sizeBytes,
      won,
    });
    return attachServerTiming(NextResponse.json({ material: updated }), perf);
  }

  return jsonError("Storage backend is not recognized.", 500);
}
