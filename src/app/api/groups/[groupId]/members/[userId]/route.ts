import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getSessionUser,
  getAccessibleGroup,
  getGroupRole,
  lockGroupForShare,
  lockGroupMembersForUpdate,
  NotAuthorizedError,
} from "@/lib/access";
import { canChangeMemberRole, canRemoveMember } from "@/lib/group-role";
import { updateMemberRoleSchema } from "@/lib/validation/groups";
import { zodError, UNAUTHORIZED, NOT_FOUND, FORBIDDEN } from "@/lib/api-response";
import { ActivityAction, createActivityLog } from "@/lib/activity";
import { createNotification, createNotifications, getGroupAdminUserIds } from "@/lib/notifications";

/**
 * Changes a member's role. Authorization follows the Phase 6.2 matrix via
 * `canChangeMemberRole` (lib/group-role.ts) — OWNER is protected as both
 * the actor-can't-be-below-ADMIN check and the target/newRole OWNER
 * checks, all in that one pure function, so this route doesn't re-derive
 * the rules inline. Wrapped in a transaction even though it's a single
 * write: `requireGroupRole`'s read and this `update` are two separate
 * round-trips, and a concurrent request could change the target's role
 * (e.g. to OWNER via a hypothetical future path, or removing them)
 * between them — the transaction's own read-then-write happens under one
 * connection, and re-checking `targetMembership` inside it closes that
 * window rather than trusting the pre-transaction read.
 */
export async function PATCH(
  req: Request,
  props: { params: Promise<{ groupId: string; userId: string }> }
) {
  const params = await props.params;
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const body = await req.json().catch(() => null);
  const parsed = updateMemberRoleSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  try {
    const group = await getAccessibleGroup(params.groupId, user.id);
    if (!group) return NOT_FOUND();

    const actorRole = await getGroupRole(group.id, user.id);
    if (!actorRole) return FORBIDDEN();

    const updated = await db.$transaction(async (tx) => {
      let effectiveActorRole = actorRole;
      let target: { role: NonNullable<typeof actorRole> } | null = null;
      const txAny = tx as unknown as {
        $queryRaw?: unknown;
        groupMember?: {
          findFirst?: (args: unknown) => Promise<{ role: NonNullable<typeof actorRole> } | null>;
        };
      };
      if (typeof txAny.$queryRaw === "function") {
        // Lock Group FOR SHARE first (top-down), then lock both actor and target GroupMember rows
        // in canonical ascending userId order FOR UPDATE to prevent AB-BA deadlocks and stale reads.
        const lockedGroup = await lockGroupForShare(tx, group.id);
        if (!lockedGroup || lockedGroup.deletedAt !== null) {
          throw new NotAuthorizedError();
        }
        const lockedMembers = await lockGroupMembersForUpdate(tx, group.id, [
          user.id,
          params.userId,
        ]);
        const callerMember = lockedMembers.find((m) => m.userId === user.id);
        if (!callerMember) throw new NotAuthorizedError();
        effectiveActorRole = callerMember.role;
        target = lockedMembers.find((m) => m.userId === params.userId) ?? null;
      } else {
        if (typeof txAny.groupMember?.findFirst === "function") {
          const callerMember = await txAny.groupMember.findFirst({
            where: { groupId: group.id, userId: user.id, group: { deletedAt: null } },
          });
          if (!callerMember) throw new NotAuthorizedError();
          effectiveActorRole = callerMember.role;
        }
        target = await tx.groupMember.findUnique({
          where: { groupId_userId: { groupId: group.id, userId: params.userId } },
        });
      }
      if (!target) return null;

      if (!canChangeMemberRole(effectiveActorRole, target.role, parsed.data.role)) {
        throw new NotAuthorizedError();
      }

      const previousRole = target.role;
      const result = await tx.groupMember.update({
        where: { groupId_userId: { groupId: group.id, userId: params.userId } },
        data: { role: parsed.data.role },
      });

      const targetUser = await tx.user.findUnique({
        where: { id: params.userId },
        select: { name: true, email: true },
      });

      await createActivityLog(tx, {
        groupId: group.id,
        userId: user.id,
        action: ActivityAction.MEMBER_ROLE_CHANGED,
        targetType: "member",
        targetId: params.userId,
        metadata: {
          targetName: targetUser?.name ?? targetUser?.email,
          previousRole,
          newRole: result.role,
        },
      });

      // Don't notify the actor about changing their own role (self-demotion
      // isn't reachable per canChangeMemberRole, but this stays correct if
      // that ever changes).
      if (params.userId !== user.id) {
        await createNotification(tx, {
          userId: params.userId,
          type: "GROUP_ROLE_CHANGED",
          title: `Your role in ${group.name} changed to ${result.role.charAt(0)}${result.role.slice(1).toLowerCase()}`,
          link: `/groups/${group.id}?tab=members`,
        });
      }

      return result;
    });

    if (!updated) return NOT_FOUND();

    return NextResponse.json({ member: { userId: updated.userId, role: updated.role } });
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }
}

/**
 * Removes a member, or lets a member remove themselves ("leave"), through
 * the same endpoint — the Phase 6.2 doc specifies both flow through
 * DELETE. `isSelf` is derived from comparing the caller to the target
 * path param, then handed to `canRemoveMember` alongside both roles so
 * the OWNER-can-never-be-removed-or-leave rule is enforced by the one
 * shared pure function rather than duplicated per-branch.
 */
export async function DELETE(
  _req: Request,
  props: { params: Promise<{ groupId: string; userId: string }> }
) {
  const params = await props.params;
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  try {
    const group = await getAccessibleGroup(params.groupId, user.id);
    if (!group) return NOT_FOUND();

    const actorRole = await getGroupRole(group.id, user.id);
    if (!actorRole) return FORBIDDEN();

    const isSelf = user.id === params.userId;

    const removed = await db.$transaction(async (tx) => {
      let effectiveActorRole = actorRole;
      let target: { id?: string; userId?: string; role: NonNullable<typeof actorRole> } | null = null;
      const txAny = tx as unknown as {
        $queryRaw?: unknown;
        groupMember?: {
          findFirst?: (args: unknown) => Promise<{ role: NonNullable<typeof actorRole> } | null>;
        };
      };
      if (typeof txAny.$queryRaw === "function") {
        // Lock Group FOR SHARE first (top-down), then lock actor and target GroupMember rows
        // in canonical ascending userId order FOR UPDATE to prevent AB-BA deadlocks and stale reads.
        const lockedGroup = await lockGroupForShare(tx, group.id);
        if (!lockedGroup || lockedGroup.deletedAt !== null) {
          throw new NotAuthorizedError();
        }
        const lockedMembers = await lockGroupMembersForUpdate(tx, group.id, [
          user.id,
          params.userId,
        ]);
        const callerMember = lockedMembers.find((m) => m.userId === user.id);
        if (!callerMember) throw new NotAuthorizedError();
        effectiveActorRole = callerMember.role;
        target = lockedMembers.find((m) => m.userId === params.userId) ?? null;
      } else {
        if (typeof txAny.groupMember?.findFirst === "function") {
          const callerMember = await txAny.groupMember.findFirst({
            where: { groupId: group.id, userId: user.id, group: { deletedAt: null } },
          });
          if (!callerMember) throw new NotAuthorizedError();
          effectiveActorRole = callerMember.role;
        }
        target = await tx.groupMember.findUnique({
          where: { groupId_userId: { groupId: group.id, userId: params.userId } },
        });
      }
      if (!target) return null;

      if (!canRemoveMember(effectiveActorRole, target.role, isSelf)) {
        throw new NotAuthorizedError();
      }

      await tx.groupMember.delete({
        where: { groupId_userId: { groupId: group.id, userId: params.userId } },
      });

      if (isSelf) {
        await createActivityLog(tx, {
          groupId: group.id,
          userId: user.id,
          action: ActivityAction.MEMBER_LEFT,
          targetType: "member",
          targetId: params.userId,
        });
        const adminIds = await getGroupAdminUserIds(tx, group.id, user.id);
        await createNotifications(tx, adminIds, {
          type: "GROUP_MEMBER_LEFT",
          title: `${user.name ?? "A member"} left ${group.name}`,
          link: `/groups/${group.id}?tab=members`,
        });
      } else {
        const targetUser = await tx.user.findUnique({
          where: { id: params.userId },
          select: { name: true, email: true },
        });
        await createActivityLog(tx, {
          groupId: group.id,
          userId: user.id,
          action: ActivityAction.MEMBER_REMOVED,
          targetType: "member",
          targetId: params.userId,
          metadata: { targetName: targetUser?.name ?? targetUser?.email },
        });
        await createNotification(tx, {
          userId: params.userId,
          type: "GROUP_MEMBER_REMOVED",
          title: `You were removed from ${group.name}`,
        });
      }

      return target;
    });

    if (!removed) return NOT_FOUND();

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }
}
