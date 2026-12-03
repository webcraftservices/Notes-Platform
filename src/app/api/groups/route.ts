import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser } from "@/lib/access";
import { createGroupSchema } from "@/lib/validation/groups";
import { zodError, jsonError, UNAUTHORIZED } from "@/lib/api-response";
import { ActivityAction, createActivityLog } from "@/lib/activity";
import {
  assertCanJoinOrCreateGroup,
  StructuralLimitExceededError,
} from "@/lib/billing/structural-limits";

/** Lists every Group the caller belongs to, with their role and member count. */
export async function GET() {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const memberships = await db.groupMember.findMany({
    where: { userId: user.id, group: { deletedAt: null } },
    include: { group: { include: { _count: { select: { members: true } } } } },
    orderBy: { joinedAt: "desc" },
  });

  const groups = memberships.map((membership) => ({
    id: membership.group.id,
    name: membership.group.name,
    description: membership.group.description,
    role: membership.role,
    memberCount: membership.group._count.members,
    createdAt: membership.group.createdAt,
    updatedAt: membership.group.updatedAt,
  }));

  return NextResponse.json({ groups });
}

/**
 * Creates a Group and makes the caller its OWNER. Group.ownerId and the
 * OWNER GroupMember row are created inside a single transaction so the
 * "exactly one OWNER" invariant (spec §34) is never briefly broken by a
 * partial write — a crash between the two inserts is impossible, not just
 * unlikely.
 */
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const body = await req.json().catch(() => null);
  const parsed = createGroupSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  try {
    await assertCanJoinOrCreateGroup(user.id);
  } catch (err) {
    if (err instanceof StructuralLimitExceededError) {
      return jsonError(err.message, err.status, {
        code: err.code,
        resource: err.resource,
        currentCount: err.currentCount,
        limit: err.limit,
      });
    }
    throw err;
  }

  const group = await db.$transaction(async (tx) => {
    const created = await tx.group.create({
      data: {
        name: parsed.data.name,
        description: parsed.data.description,
        ownerId: user.id,
      },
    });
    await tx.groupMember.create({
      data: { groupId: created.id, userId: user.id, role: "OWNER" },
    });
    // No notification here: the owner is the only member so far, and per
    // spec §7 an actor is never notified about their own action.
    await createActivityLog(tx, {
      groupId: created.id,
      userId: user.id,
      action: ActivityAction.GROUP_CREATED,
      targetType: "group",
      targetId: created.id,
      metadata: { targetName: created.name },
    });
    return created;
  });

  return NextResponse.json({ group: { ...group, role: "OWNER", memberCount: 1 } }, { status: 201 });
}
