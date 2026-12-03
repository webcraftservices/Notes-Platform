import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser } from "@/lib/access";
import { getStorageService } from "@/lib/services/storage";
import { deleteStorageObjectSafely } from "@/lib/services/storage-cleanup";
import { S3StorageService } from "@/lib/services/storage-s3";
import { getStorageUsage } from "@/lib/storage-usage";
import { validateUploadedBytesSignature } from "@/lib/file-signature";
import { jsonError, UNAUTHORIZED } from "@/lib/api-response";
import { attachServerTiming, createPhaseTimer } from "@/lib/observability/perf";

/** Maximum file size accepted via server-side S3 relay (25 MiB). */
const S3_SERVER_RELAY_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Authenticated server-side upload relay fallback for S3/R2 backends.
 *
 * Normally uploads go straight from the browser to the S3/R2 presigned URL.
 * When a browser-direct cross-origin PUT fails due to bucket CORS configuration
 * (e.g., local dev origins blocked on R2 preflight), `useMaterialUpload` falls
 * back to this route for uploads <= 25 MiB rather than failing or leaving a
 * dangling `UPLOADING` material row.
 */
export async function PUT(req: Request, props: { params: Promise<{ materialId: string }> }) {
  const params = await props.params;
  const perf = createPhaseTimer("materials.upload_relay");
  const user = await perf.measure("auth", () => getSessionUser());
  if (!user) return UNAUTHORIZED();

  const storage = getStorageService();
  if (!(storage instanceof S3StorageService)) {
    return jsonError("Upload relay is only available for object storage backends.", 400);
  }

  const declaredLen = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLen) && declaredLen > S3_SERVER_RELAY_MAX_BYTES) {
    return jsonError(
      `Direct upload to object storage was blocked by CORS/network policy, and this file exceeds the ${Math.round(
        S3_SERVER_RELAY_MAX_BYTES / (1024 * 1024)
      )}MB server relay limit. Configure bucket CORS to upload larger files directly.`,
      413,
      { code: "RELAY_SIZE_LIMIT_EXCEEDED" }
    );
  }

  const material = await perf.measure("material_lookup", () =>
    db.material.findFirst({
      where: { id: params.materialId, deletedAt: null },
    })
  );
  if (!material || material.deletedAt != null) {
    return jsonError("Unknown upload target.", 404);
  }
  if (material.ownerId !== user.id) {
    return jsonError("Not authorized.", 403);
  }
  if (material.status !== "UPLOADING" || !material.storageKey) {
    return jsonError("This upload has already been completed or is no longer valid.", 409);
  }

  const dbAny = db as unknown as {
    groupMember?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    topic?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    chapter?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
    subject?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> };
  };

  // Validate group/hierarchy scope, check storage quota, and buffer the incoming
  // relay body concurrently once ownership & UPLOADING status are verified.
  const [member, activeTopic, activeChapter, activeSubject, usage, arrayBuffer] =
    await perf.measure("scope_quota_and_buffer", () =>
      Promise.all([
        material.groupId && typeof dbAny.groupMember?.findFirst === "function"
          ? dbAny.groupMember.findFirst({
              where: { groupId: material.groupId, userId: user.id, group: { deletedAt: null } },
              select: { id: true },
            })
          : Promise.resolve(undefined),
        material.topicId && typeof dbAny.topic?.findFirst === "function"
          ? dbAny.topic.findFirst({ where: { id: material.topicId, deletedAt: null }, select: { id: true } })
          : Promise.resolve(undefined),
        material.chapterId && typeof dbAny.chapter?.findFirst === "function"
          ? dbAny.chapter.findFirst({ where: { id: material.chapterId, deletedAt: null }, select: { id: true } })
          : Promise.resolve(undefined),
        material.subjectId && typeof dbAny.subject?.findFirst === "function"
          ? dbAny.subject.findFirst({ where: { id: material.subjectId, deletedAt: null }, select: { id: true } })
          : Promise.resolve(undefined),
        getStorageUsage(user.id),
        req.arrayBuffer(),
      ])
    );

  if (material.groupId && member === null) return jsonError("Unknown upload target.", 404);
  if (material.topicId && activeTopic === null) return jsonError("Unknown upload target.", 404);
  if (material.chapterId && activeChapter === null) return jsonError("Unknown upload target.", 404);
  if (material.subjectId && activeSubject === null) return jsonError("Unknown upload target.", 404);

  const buffer = Buffer.from(arrayBuffer);

  if (buffer.byteLength === 0) {
    return jsonError("Uploaded file is empty.", 400);
  }
  if (buffer.byteLength > S3_SERVER_RELAY_MAX_BYTES) {
    return jsonError(
      `File exceeds the ${Math.round(S3_SERVER_RELAY_MAX_BYTES / (1024 * 1024))}MB server relay limit.`,
      413,
      { code: "RELAY_SIZE_LIMIT_EXCEEDED" }
    );
  }
  if (buffer.byteLength > usage.plan.maxFileSizeBytes) {
    return jsonError(
      `File exceeds your plan's ${Math.round(usage.plan.maxFileSizeBytes / (1024 * 1024))}MB limit.`,
      413
    );
  }
  if (buffer.byteLength > usage.remainingBytes) {
    return jsonError("This would exceed your plan's storage limit.", 413);
  }

  const signatureCheck = await validateUploadedBytesSignature({
    buffer,
    mimeType: material.mimeType,
    filename: material.originalFilename,
    isFullBuffer: true,
  });
  if (!signatureCheck.valid) {
    perf.emit({ status: 415, outcome: "signature_mismatch", materialType: material.type });
    return jsonError(
      signatureCheck.userMessage ?? "File contents do not match the declared file type.",
      415,
      { code: "FILE_SIGNATURE_MISMATCH" }
    );
  }

  await perf.measure("r2_put", () =>
    storage.putObjectBuffer(
      material.storageKey!,
      buffer,
      material.mimeType ?? "application/octet-stream"
    )
  );

  // Guard against concurrent deletion while uploading to S3
  const stillUploading = await perf.measure("post_put_check", () =>
    db.material.findFirst({
      where: { id: material.id, deletedAt: null, status: "UPLOADING" },
      select: { id: true },
    })
  );
  if (!stillUploading) {
    await deleteStorageObjectSafely(material.storageKey, {
      route: "materials/[materialId]/upload-relay",
      op: "cleanup-concurrently-deleted-relay-upload",
      materialId: material.id,
      userId: user.id,
      storageService: storage,
    });
    perf.emit({ status: 404, outcome: "concurrent_delete", sizeBytes: buffer.byteLength });
    return jsonError("Unknown upload target.", 404);
  }

  perf.emit({ status: 200, sizeBytes: buffer.byteLength, materialType: material.type });
  return attachServerTiming(
    NextResponse.json({ success: true, sizeBytes: buffer.byteLength, relayed: true }),
    perf
  );
}
