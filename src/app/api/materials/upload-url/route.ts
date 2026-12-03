import { NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import {
  getSessionUser,
  getPrimaryWorkspace,
  assertActiveGroupMemberForCreation,
  NotAuthorizedError,
} from "@/lib/access";
import { requestUploadSchema } from "@/lib/validation/materials";
import {
  resolveMaterialScope,
  ScopeNotFoundError,
} from "@/lib/materials-scope";
import { resolveMaterialType, guessExtension } from "@/lib/mime";
import { validateDeclaredUploadMetadata } from "@/lib/file-signature";
import { getStorageService } from "@/lib/services/storage";
import { getStorageUsage } from "@/lib/storage-usage";
import { zodError, UNAUTHORIZED, FORBIDDEN, NOT_FOUND, jsonError } from "@/lib/api-response";
import { attachServerTiming, createPhaseTimer } from "@/lib/observability/perf";
import {
  EntitlementQuotaExceededError,
  releaseReservation,
  reserveQuota,
} from "@/lib/billing/entitlements";
import {
  assertCostProtectionClear,
  CostAnomalyThrottleError,
  EmergencyControlActiveError,
} from "@/lib/billing/cost-protection";

const S3_SERVER_RELAY_MAX_BYTES = 25 * 1024 * 1024;

export async function POST(req: Request) {
  const perf = createPhaseTimer("materials.upload_url");
  const user = await perf.measure("auth", () => getSessionUser());
  if (!user) return UNAUTHORIZED();

  const body = await req.json().catch(() => null);
  const parsed = requestUploadSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);
  const { filename, mimeType, sizeBytes, ...scopeInput } = parsed.data;

  // Normalize MIME: strip any parameters (e.g. "audio/webm;codecs=opus")
  const mimeTypeStr = String(mimeType ?? "");
  const baseMimeType = ((mimeTypeStr.split(";")[0] ?? "").trim()).toLowerCase();

  const metaValidation = validateDeclaredUploadMetadata(filename, baseMimeType);
  if (!metaValidation.ok) {
    perf.emit({ status: metaValidation.status, outcome: metaValidation.code.toLowerCase() });
    return jsonError(metaValidation.message, metaValidation.status, {
      code: metaValidation.code,
    });
  }

  const materialType = resolveMaterialType(baseMimeType);
  if (!materialType) {
    return jsonError(
      "That file type isn't supported yet. Supported: PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), CSV, text/Markdown, images, audio, and video.",
      415
    );
  }

  const hasExplicitScope = Boolean(
    scopeInput.topicId || scopeInput.chapterId || scopeInput.subjectId
  );

  let usage;
  let workspace: Awaited<ReturnType<typeof getPrimaryWorkspace>> | null = null;
  let preResolvedScope:
    | { ok: true; value: Awaited<ReturnType<typeof resolveMaterialScope>> }
    | { ok: false; error: unknown }
    | null = null;
  try {
    [usage, workspace, preResolvedScope] = await Promise.all([
      perf.measure("quota_precheck", () => getStorageUsage(user.id)),
      hasExplicitScope
        ? Promise.resolve(null)
        : perf.measure("workspace_lookup", () => getPrimaryWorkspace(user.id)),
      hasExplicitScope
        ? perf.measure("scope_resolve", () =>
            resolveMaterialScope(scopeInput, user.id, "").then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error })
            )
          )
        : Promise.resolve(null),
    ]);
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }
  const { plan, remainingBytes } = usage;

  if (sizeBytes > plan.maxFileSizeBytes) {
    perf.emit({ status: 413, outcome: "max_file_size", materialType });
    return jsonError(
      `File exceeds your plan's ${Math.round(plan.maxFileSizeBytes / (1024 * 1024))}MB per-file limit.`,
      413
    );
  }
  if (sizeBytes > remainingBytes) {
    perf.emit({ status: 413, outcome: "quota_exceeded", materialType });
    return jsonError("This would exceed your plan's storage limit.", 413);
  }

  let scope;
  try {
    if (preResolvedScope) {
      if (!preResolvedScope.ok) throw preResolvedScope.error;
      scope = preResolvedScope.value;
    } else {
      scope = { workspaceId: workspace!.id, groupId: null, subjectId: null, chapterId: null, topicId: null };
    }
  } catch (err) {
    if (err instanceof ScopeNotFoundError) return NOT_FOUND();
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  if (!scope) {
    return jsonError("Couldn't resolve material scope.", 400);
  }

  const materialId = nanoid(21);
  const storageKey = `materials/${user.id}/${materialId}.${guessExtension(baseMimeType)}`;
  const uploadOperationId = `material-upload:${materialId}`;

  const dbAny = db as unknown as {
    $transaction?: unknown;
    entitlementBucket?: { findMany?: unknown };
  };
  let reservedMaterialQuota = false;
  try {
    await assertCostProtectionClear({
      userId: user.id,
      controlKey: "EMERGENCY_DISABLE_UPLOADS",
      operation: "material_upload",
    });
    if (
      typeof dbAny.$transaction === "function" &&
      typeof dbAny.entitlementBucket?.findMany === "function"
    ) {
      await reserveQuota({
        userId: user.id,
        resourceType: "MATERIAL_UPLOAD",
        quantity: 1,
        operationId: uploadOperationId,
        ttlMs: 60 * 60 * 1000,
      });
      reservedMaterialQuota = true;
    }
  } catch (err) {
    if (err instanceof EmergencyControlActiveError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof CostAnomalyThrottleError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof EntitlementQuotaExceededError) {
      return jsonError(err.message, err.status, {
        code: err.code,
        resourceType: err.resourceType,
        available: err.available,
        required: err.required,
        plan: err.canonicalPlan,
      });
    }
    throw err;
  }

  let material;
  try {
    material = await perf.measure("tx_create", () =>
      db.$transaction(async (tx) => {
        if (scope.groupId) {
          await assertActiveGroupMemberForCreation(tx, scope.groupId, user.id);
        }

        const [activeTopic, activeChapter, activeSubject] = await Promise.all([
          scope.topicId && typeof tx.topic?.findFirst === "function"
            ? tx.topic.findFirst({ where: { id: scope.topicId, deletedAt: null }, select: { id: true } })
            : Promise.resolve(undefined),
          scope.chapterId && typeof tx.chapter?.findFirst === "function"
            ? tx.chapter.findFirst({ where: { id: scope.chapterId, deletedAt: null }, select: { id: true } })
            : Promise.resolve(undefined),
          scope.subjectId && typeof tx.subject?.findFirst === "function"
            ? tx.subject.findFirst({ where: { id: scope.subjectId, deletedAt: null }, select: { id: true } })
            : Promise.resolve(undefined),
        ]);

        if (scope.topicId && activeTopic === null) throw new ScopeNotFoundError("topic");
        if (scope.chapterId && activeChapter === null) throw new ScopeNotFoundError("chapter");
        if (scope.subjectId && activeSubject === null) throw new ScopeNotFoundError("subject");

        return tx.material.create({
          data: {
            id: materialId,
            ownerId: user.id,
            workspaceId: scope.workspaceId,
            groupId: scope.groupId,
            subjectId: scope.subjectId,
            chapterId: scope.chapterId,
            topicId: scope.topicId,
            type: materialType,
            title: String(filename).replace(/\.[^/.]+$/, "") || String(filename),
            originalFilename: String(filename),
            // Persist the normalized base MIME type (without parameters)
            mimeType: baseMimeType,
            storageKey,
            status: "UPLOADING",
          },
        });
      })
    );
  } catch (err) {
    if (reservedMaterialQuota) {
      await releaseReservation({
        operationId: uploadOperationId,
        reason: "Material creation failed during upload initialization",
      }).catch(() => undefined);
    }
    if (err instanceof ScopeNotFoundError) return NOT_FOUND();
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  let storage: ReturnType<typeof getStorageService>;
  let uploadUrl: string;
  try {
    storage = getStorageService();
    ({ uploadUrl } = await perf.measure("sign_upload_url", () =>
      storage.createUploadUrl({
        key: storageKey,
        contentType: baseMimeType,
        maxSizeBytes: plan.maxFileSizeBytes,
      })
    ));
  } catch (err) {
    if (reservedMaterialQuota) {
      await releaseReservation({
        operationId: uploadOperationId,
        reason: "Upload URL signing failed",
      }).catch(() => undefined);
    }
    await db.material
      .updateMany({
        where: { id: material.id, status: "UPLOADING" },
        data: { status: "FAILED", deletedAt: new Date() },
      })
      .catch(() => undefined);
    throw err;
  }

  const supportsServerRelay =
    typeof (storage as { putObjectBuffer?: unknown }).putObjectBuffer === "function" &&
    sizeBytes <= S3_SERVER_RELAY_MAX_BYTES;

  perf.emit({ status: 200, materialType, sizeBytes, supportsServerRelay });
  return attachServerTiming(
    NextResponse.json({
      materialId: material.id,
      uploadUrl,
      ...(supportsServerRelay
        ? { fallbackUploadUrl: `/api/materials/${material.id}/upload-relay` }
        : {}),
      abortUrl: `/api/materials/${material.id}/abort`,
      // For the S3 backend the browser needs to PUT with this exact method +
      // header; for the local backend it's the same PUT-with-body contract,
      // so the client doesn't need to branch on provider at all.
      method: "PUT",
      headers: { "Content-Type": baseMimeType },
    }),
    perf
  );
}
