import { NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { MATERIAL_LIST_SELECT } from "@/lib/material-list-select";
import {
  getSessionUser,
  getPrimaryWorkspace,
  getAccessibleGroup,
  assertActiveGroupMemberForCreation,
  NotAuthorizedError,
} from "@/lib/access";
import { createLinkMaterialSchema, listMaterialsQuerySchema } from "@/lib/validation/materials";
import {
  resolveMaterialScope,
  ScopeNotFoundError,
} from "@/lib/materials-scope";
import { zodError, jsonError, UNAUTHORIZED, NOT_FOUND, FORBIDDEN } from "@/lib/api-response";
import type { Prisma } from "@prisma/client";
import { ActivityAction, createActivityLog } from "@/lib/activity";
import {
  EntitlementQuotaExceededError,
  finalizeReservation,
  releaseReservation,
  reserveQuota,
} from "@/lib/billing/entitlements";
import {
  assertCostProtectionClear,
  CostAnomalyThrottleError,
  EmergencyControlActiveError,
} from "@/lib/billing/cost-protection";

export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const { searchParams } = new URL(req.url);
  const parsed = listMaterialsQuerySchema.safeParse(Object.fromEntries(searchParams));
  if (!parsed.success) return zodError(parsed.error);
  const { scope, groupId, subjectId, chapterId, topicId, q, tag } = parsed.data;

  const where: Prisma.MaterialWhereInput = { deletedAt: null };

  try {
    if (groupId) {
      // Phase 6.4: the Group Materials tab — list a Group's materials
      // instead of the caller's personal workspace ones. Same
      // null-vs-throw / NOT_FOUND-vs-FORBIDDEN split as the Subjects list
      // route uses for the same reason (don't leak group existence to a
      // non-member).
      const group = await getAccessibleGroup(groupId, user.id);
      if (!group) return NOT_FOUND();
      where.groupId = group.id;
    } else {
      const workspace = await getPrimaryWorkspace(user.id);
      where.workspaceId = workspace.id;
    }
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  if (scope === "archived") {
    where.archivedAt = { not: null };
  } else {
    where.archivedAt = null;
    if (scope === "unorganized") {
      where.subjectId = null;
      where.chapterId = null;
      where.topicId = null;
    }
  }

  if (topicId) where.topicId = topicId;
  else if (chapterId) where.chapterId = chapterId;
  else if (subjectId) where.subjectId = subjectId;

  if (q) {
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { originalFilename: { contains: q, mode: "insensitive" } },
    ];
  }
  if (tag) where.tags = { has: tag };

  const materials = await db.material.findMany({
    where,
    select: MATERIAL_LIST_SELECT,
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  return NextResponse.json({ materials });
}

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const body = await req.json().catch(() => null);
  const parsed = createLinkMaterialSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);
  const { title, url, ...scopeInput } = parsed.data;

  let scope;
  try {
    const workspace = await getPrimaryWorkspace(user.id);
    scope = await resolveMaterialScope(scopeInput, user.id, workspace.id);
  } catch (err) {
    if (err instanceof ScopeNotFoundError) return NOT_FOUND();
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  // A link material is just a saved reference — no fetching, extraction,
  // or "understanding" of the target page happens here. That's a
  // deliberate scope boundary, not a missing feature: real link import
  // (spec §31 — fetch, extract, index) belongs with the RAG pipeline in
  // Phase 5, where indexing already has to exist for every material type.
  try {
    await assertCostProtectionClear({
      userId: user.id,
      controlKey: "EMERGENCY_DISABLE_UPLOADS",
      operation: "material-link-create",
    });
  } catch (err) {
    if (err instanceof EmergencyControlActiveError || err instanceof CostAnomalyThrottleError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    throw err;
  }

  const linkOperationId = `material-upload:link:${nanoid(16)}`;
  const dbAny = db as unknown as {
    $transaction?: unknown;
    entitlementBucket?: { findMany?: unknown };
  };
  let reserved = false;
  if (
    typeof dbAny.$transaction === "function" &&
    typeof dbAny.entitlementBucket?.findMany === "function"
  ) {
    try {
      await reserveQuota({
        userId: user.id,
        resourceType: "MATERIAL_UPLOAD",
        quantity: 1,
        operationId: linkOperationId,
        ttlMs: 5 * 60 * 1000,
      });
      reserved = true;
    } catch (err) {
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
  }

  let material;
  try {
    material = await db.$transaction(async (tx) => {
      if (scope.groupId) {
        await assertActiveGroupMemberForCreation(tx, scope.groupId, user.id);
      }

      if (scope.topicId && typeof tx.topic?.findFirst === "function") {
        const activeTopic = await tx.topic.findFirst({
          where: { id: scope.topicId, deletedAt: null },
          select: { id: true },
        });
        if (!activeTopic) throw new ScopeNotFoundError("topic");
      }
      if (scope.chapterId && typeof tx.chapter?.findFirst === "function") {
        const activeChapter = await tx.chapter.findFirst({
          where: { id: scope.chapterId, deletedAt: null },
          select: { id: true },
        });
        if (!activeChapter) throw new ScopeNotFoundError("chapter");
      }
      if (scope.subjectId && typeof tx.subject?.findFirst === "function") {
        const activeSubject = await tx.subject.findFirst({
          where: { id: scope.subjectId, deletedAt: null },
          select: { id: true },
        });
        if (!activeSubject) throw new ScopeNotFoundError("subject");
      }

      const created = await tx.material.create({
        data: {
          ownerId: user.id,
          workspaceId: scope.workspaceId,
          groupId: scope.groupId,
          subjectId: scope.subjectId,
          chapterId: scope.chapterId,
          topicId: scope.topicId,
          type: "LINK",
          title,
          sourceUrl: url,
          status: "READY",
        },
      });

      if (created.groupId) {
        await createActivityLog(tx, {
          groupId: created.groupId,
          userId: user.id,
          action: ActivityAction.MATERIAL_ADDED,
          targetType: "material",
          targetId: created.id,
          metadata: { targetName: created.title },
        });
      }

      return created;
    });
  } catch (err) {
    if (reserved) {
      await releaseReservation({
        operationId: linkOperationId,
        reason: "Link material creation failed",
      }).catch(() => undefined);
    }
    if (err instanceof ScopeNotFoundError) return NOT_FOUND();
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  if (reserved) {
    await finalizeReservation({
      operationId: linkOperationId,
      actualQuantity: 1,
    }).catch(() => undefined);
  }

  return NextResponse.json({ material }, { status: 201 });
}
