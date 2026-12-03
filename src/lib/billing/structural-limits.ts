/**
 * Structural & Capacity Entitlement Enforcement (Subjects, Topics, Saved Notes, Groups).
 *
 * Enforces plan-level structural boundaries server-side without ever silently
 * deleting user data upon downgrade or subscription expiration:
 * - FREE: 5 active subjects, 50 total topics, 100 saved notes, up to 2 groups.
 * - PLUS / PRO: Unlimited* subjects/topics/notes (subject to disclosed fair-use
 *   abuse ceilings), up to 5 / 10 groups.
 * - Exam Packs & Transcription Packs NEVER unlock unlimited subjects/topics/notes
 *   or extra group slots.
 */

import { db } from "@/lib/db";
import { getUserPlanLimits, type PlanLimits } from "@/lib/plans";

export class StructuralLimitExceededError extends Error {
  readonly status = 403;
  readonly code = "PLAN_LIMIT_EXCEEDED";
  constructor(
    public readonly resource: "subject" | "topic" | "note" | "group",
    public readonly currentCount: number,
    public readonly limit: number,
    public readonly planLabel: string,
    message: string
  ) {
    super(message);
    this.name = "StructuralLimitExceededError";
  }
}

export async function assertCanCreateSubject(userId: string): Promise<void> {
  const subjectDelegate = (db as unknown as { subject?: { count?: unknown } }).subject;
  if (!subjectDelegate || typeof subjectDelegate.count !== "function") return;

  const limits: PlanLimits = await getUserPlanLimits(userId);
  const effectiveMax = limits.maxActiveSubjects ?? limits.fairUseMaxSubjects;

  const activeSubjects = await db.subject.count({
    where: {
      deletedAt: null,
      archivedAt: null,
      workspace: { ownerId: userId, deletedAt: null },
    },
  });

  if (activeSubjects >= effectiveMax) {
    const isUnlimitedFairUse = limits.maxActiveSubjects === null;
    throw new StructuralLimitExceededError(
      "subject",
      activeSubjects,
      effectiveMax,
      limits.label,
      isUnlimitedFairUse
        ? `Fair-use limit of ${effectiveMax} active subjects reached.`
        : `Your ${limits.label} plan supports up to ${effectiveMax} active subjects. Archive an existing subject or upgrade to Plus or Pro for unlimited subjects.`
    );
  }
}

export async function assertCanCreateTopic(userId: string): Promise<void> {
  const topicDelegate = (db as unknown as { topic?: { count?: unknown } }).topic;
  if (!topicDelegate || typeof topicDelegate.count !== "function") return;

  const limits: PlanLimits = await getUserPlanLimits(userId);
  const effectiveMax = limits.maxTopicsTotal ?? limits.fairUseMaxTopics;

  const totalTopics = await db.topic.count({
    where: {
      deletedAt: null,
      chapter: {
        deletedAt: null,
        subject: {
          deletedAt: null,
          workspace: { ownerId: userId, deletedAt: null },
        },
      },
    },
  });

  if (totalTopics >= effectiveMax) {
    const isUnlimitedFairUse = limits.maxTopicsTotal === null;
    throw new StructuralLimitExceededError(
      "topic",
      totalTopics,
      effectiveMax,
      limits.label,
      isUnlimitedFairUse
        ? `Fair-use limit of ${effectiveMax} topics reached.`
        : `Your ${limits.label} plan supports up to ${effectiveMax} topics. Upgrade to Plus or Pro for unlimited topics.`
    );
  }
}

export async function assertCanCreateSavedNote(userId: string): Promise<void> {
  const noteDelegate = (db as unknown as { note?: { count?: unknown } }).note;
  if (!noteDelegate || typeof noteDelegate.count !== "function") return;

  const limits: PlanLimits = await getUserPlanLimits(userId);
  const effectiveMax = limits.maxSavedNotes ?? limits.fairUseMaxSavedNotes;

  const savedNotes = await db.note.count({
    where: {
      authorId: userId,
      deletedAt: null,
    },
  });

  if (savedNotes >= effectiveMax) {
    const isUnlimitedFairUse = limits.maxSavedNotes === null;
    throw new StructuralLimitExceededError(
      "note",
      savedNotes,
      effectiveMax,
      limits.label,
      isUnlimitedFairUse
        ? `Fair-use limit of ${effectiveMax} saved notes reached.`
        : `Your ${limits.label} plan supports up to ${effectiveMax} saved notes. Upgrade to Plus or Pro for unlimited saved notes.`
    );
  }
}

export async function assertCanJoinOrCreateGroup(userId: string): Promise<void> {
  const groupMemberDelegate = (db as unknown as { groupMember?: { count?: unknown } }).groupMember;
  if (!groupMemberDelegate || typeof groupMemberDelegate.count !== "function") return;

  const limits: PlanLimits = await getUserPlanLimits(userId);
  const currentGroups = await db.groupMember.count({
    where: {
      userId,
      group: { deletedAt: null },
    },
  });

  if (currentGroups >= limits.maxGroupsJoined) {
    throw new StructuralLimitExceededError(
      "group",
      currentGroups,
      limits.maxGroupsJoined,
      limits.label,
      `Your ${limits.label} plan allows joining up to ${limits.maxGroupsJoined} groups. Leave a group or upgrade your plan to join more.`
    );
  }
}
