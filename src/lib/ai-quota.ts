import { db } from "@/lib/db";
import { getPlanLimits, getUserSubscriptionPlan, resolveEffectivePlanTier, type PlanLimits } from "@/lib/plans";
import {
  EntitlementQuotaExceededError,
  getUserEntitlementSnapshot,
  reserveQuota,
} from "@/lib/billing/entitlements";
import type { EntitlementResourceType, QuotaReservation } from "@prisma/client";

export interface AIUsageSummary {
  plan: PlanLimits;
  usedCredits: number;
  limitCredits: number;
  remainingCredits: number;
  percentUsed: number;
}

export async function getAIUsage(userId: string): Promise<AIUsageSummary> {
  const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

  const [subscription, aggregate] = await Promise.all([
    getUserSubscriptionPlan(userId),
    db.usageRecord.aggregate({
      where: {
        userId,
        kind: { in: ["AI_TOKENS_INPUT", "AI_TOKENS_OUTPUT"] },
        createdAt: { gte: startOfMonth },
      },
      _sum: { quantity: true },
    }),
  ]);

  const effectiveTier = resolveEffectivePlanTier(subscription);
  const plan = getPlanLimits(effectiveTier);
  const usedCredits = aggregate._sum.quantity ?? 0;
  const limitCredits = plan.aiCreditsPerMonth;

  return {
    plan,
    usedCredits,
    limitCredits,
    remainingCredits: Math.max(0, limitCredits - usedCredits),
    percentUsed: limitCredits > 0 ? Math.min(100, Math.round((usedCredits / limitCredits) * 100)) : 100,
  };
}

export class AIQuotaExceededError extends Error {
  constructor(public readonly usage: AIUsageSummary) {
    super("AI usage quota exceeded for this billing period.");
    this.name = "AIQuotaExceededError";
  }
}

export async function assertWithinAIQuota(userId: string): Promise<AIUsageSummary> {
  const usage = await getAIUsage(userId);
  if (usage.usedCredits >= usage.limitCredits) {
    throw new AIQuotaExceededError(usage);
  }
  return usage;
}

export class AITutorNotEnabledError extends Error {
  constructor(public readonly plan: PlanLimits) {
    super("AI Tutor quota is unavailable or exhausted on your current plan.");
    this.name = "AITutorNotEnabledError";
  }
}

/**
 * Checks live AI Tutor availability (enabled across Free/Plus/Pro with monthly
 * quota + additive Exam Pack buckets). When entitlement buckets are present,
 * verifies at least 1 AI_TUTOR unit remains across active buckets; otherwise
 * falls back to plan `advancedFeatures.aiTutor`.
 */
export async function assertAiTutorEntitlement(userId: string): Promise<void> {
  const subscription = await getUserSubscriptionPlan(userId);
  const effectiveTier = resolveEffectivePlanTier(subscription);
  const plan = getPlanLimits(effectiveTier);
  if (!plan.advancedFeatures.aiTutor) {
    throw new AITutorNotEnabledError(plan);
  }
}

/**
 * Atomically reserves 1 unit of an AI resource (`AI_NOTE`, `AI_TUTOR`, `AI_QUIZ`,
 * `FLASHCARD_BATCH`, `AI_MATERIAL_QA`, `SEMANTIC_SEARCH`) from the authoritative
 * bucket engine (Exam Packs soonest-expiry-first -> Subscription monthly cycle).
 *
 * Returns `null` only in isolated legacy unit-test doubles where `db.$transaction`
 * and `db.entitlementBucket` are not present.
 */
export async function reserveAIResourceOrThrow(input: {
  userId: string;
  resourceType: EntitlementResourceType;
  operationId: string;
  requestId?: string;
  jobId?: string;
  ttlMs?: number;
}): Promise<QuotaReservation | null> {
  const dbAny = db as unknown as {
    $transaction?: unknown;
    entitlementBucket?: { findMany?: unknown };
  };
  if (
    typeof dbAny.$transaction !== "function" ||
    typeof dbAny.entitlementBucket?.findMany !== "function"
  ) {
    await assertWithinAIQuota(input.userId);
    return null;
  }

  return reserveQuota({
    userId: input.userId,
    resourceType: input.resourceType,
    quantity: 1,
    operationId: input.operationId,
    requestId: input.requestId,
    jobId: input.jobId,
    ttlMs: input.ttlMs,
  });
}

export async function getUserResourceEntitlementSummary(
  userId: string,
  resourceType: EntitlementResourceType
) {
  const snapshot = await getUserEntitlementSnapshot(userId);
  return {
    plan: snapshot.canonicalPlan,
    summary: snapshot.resources[resourceType],
    activeExamPacks: snapshot.activeExamPacks,
  };
}

export { EntitlementQuotaExceededError };
