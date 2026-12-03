/**
 * Centralized plan configuration backed by the authoritative product catalog
 * in `src/lib/billing/catalog.ts`. Every limit-check in the app reads from
 * here and the authoritative entitlement engine — never hard-code storage caps,
 * file-size limits, or quotas inline in routes or UI components.
 */

import { db } from "@/lib/db";
import type { PlanTier, SubscriptionStatus } from "@prisma/client";
import {
  SUBSCRIPTION_PLAN_SPECS,
  normalizeToCanonicalPlanTier,
  type CanonicalPlanTier,
  type SubscriptionPlanSpec,
} from "@/lib/billing/catalog";

export interface PlanLimits {
  tier: CanonicalPlanTier;
  label: string;
  storageBytes: number;
  maxFileSizeBytes: number;
  materialsPerMonth: number;
  maxActiveSubjects: number | null;
  maxTopicsTotal: number | null;
  maxSavedNotes: number | null;
  fairUseMaxSubjects: number;
  fairUseMaxTopics: number;
  fairUseMaxSavedNotes: number;
  aiNoteGenerationsPerMonth: number;
  aiTutorMessagesPerMonth: number;
  aiQuizzesPerMonth: number;
  flashcardBatchesPerMonth: number;
  flashcardReviewsUnlimited: boolean;
  transcriptionMinutesPerMonth: number;
  /** Compatibility alias for recordingMinutesPerMonth = transcriptionMinutesPerMonth */
  recordingMinutesPerMonth: number;
  /** Legacy compatibility field (kept for summary DTO consumers) */
  aiCreditsPerMonth: number;
  maxGroupsJoined: number;
  /** Compatibility alias kept for group member checks where referenced */
  maxGroupMembers: number;
  semanticSearchTier: SubscriptionPlanSpec["semanticSearchTier"];
  semanticSearchesPerMonth: number;
  aiMaterialQaTier: SubscriptionPlanSpec["aiMaterialQaTier"];
  aiMaterialQaMessagesPerMonth: number;
  learningAnalyticsTier: SubscriptionPlanSpec["learningAnalyticsTier"];
  priorityProcessing: SubscriptionPlanSpec["priorityProcessing"];
  advancedFeatures: {
    googleDriveSync: boolean;
    speakerDetection: boolean;
    aiTutor: boolean;
    prioritySupport: boolean;
    priorityProcessing: boolean;
    enhancedSemanticSearch: boolean;
    advancedAnalytics: boolean;
  };
}

function buildPlanLimits(spec: SubscriptionPlanSpec): PlanLimits {
  // Approximate token-equivalent display ceiling for legacy compatibility fields only
  const compatAiCredits =
    spec.aiNoteGenerationsPerMonth * 8000 +
    spec.aiTutorMessagesPerMonth * 1500 +
    spec.aiQuizzesPerMonth * 4000 +
    spec.flashcardBatchesPerMonth * 4000;

  return {
    tier: spec.tier,
    label: spec.label,
    storageBytes: spec.storageBytes,
    maxFileSizeBytes: spec.maxFileSizeBytes,
    materialsPerMonth: spec.materialsPerMonth,
    maxActiveSubjects: spec.maxActiveSubjects,
    maxTopicsTotal: spec.maxTopicsTotal,
    maxSavedNotes: spec.maxSavedNotes,
    fairUseMaxSubjects: spec.fairUseMaxSubjects,
    fairUseMaxTopics: spec.fairUseMaxTopics,
    fairUseMaxSavedNotes: spec.fairUseMaxSavedNotes,
    aiNoteGenerationsPerMonth: spec.aiNoteGenerationsPerMonth,
    aiTutorMessagesPerMonth: spec.aiTutorMessagesPerMonth,
    aiQuizzesPerMonth: spec.aiQuizzesPerMonth,
    flashcardBatchesPerMonth: spec.flashcardBatchesPerMonth,
    flashcardReviewsUnlimited: spec.flashcardReviewsUnlimited,
    transcriptionMinutesPerMonth: spec.transcriptionMinutesPerMonth,
    recordingMinutesPerMonth: spec.transcriptionMinutesPerMonth,
    aiCreditsPerMonth: compatAiCredits,
    maxGroupsJoined: spec.maxGroupsJoined,
    maxGroupMembers: spec.tier === "FREE" ? 10 : spec.tier === "PLUS" ? 25 : 50,
    semanticSearchTier: spec.semanticSearchTier,
    semanticSearchesPerMonth: spec.semanticSearchesPerMonth,
    aiMaterialQaTier: spec.aiMaterialQaTier,
    aiMaterialQaMessagesPerMonth: spec.aiMaterialQaMessagesPerMonth,
    learningAnalyticsTier: spec.learningAnalyticsTier,
    priorityProcessing: spec.priorityProcessing,
    advancedFeatures: {
      googleDriveSync: spec.googleDriveSync,
      speakerDetection: spec.tier !== "FREE",
      aiTutor: true,
      prioritySupport: spec.tier === "PRO",
      priorityProcessing: spec.priorityProcessing === "PRIORITY",
      enhancedSemanticSearch: spec.semanticSearchTier !== "LIMITED",
      advancedAnalytics: spec.learningAnalyticsTier === "ADVANCED",
    },
  };
}

const FREE_LIMITS = buildPlanLimits(SUBSCRIPTION_PLAN_SPECS.FREE);
const PLUS_LIMITS = buildPlanLimits(SUBSCRIPTION_PLAN_SPECS.PLUS);
const PRO_LIMITS = buildPlanLimits(SUBSCRIPTION_PLAN_SPECS.PRO);

export const PLAN_LIMITS: Record<PlanTier, PlanLimits> = {
  FREE: FREE_LIMITS,
  PLUS: PLUS_LIMITS,
  STUDENT: PLUS_LIMITS,
  PRO: PRO_LIMITS,
  TEAM: PRO_LIMITS,
  INSTITUTION: PRO_LIMITS,
};

export function getPlanLimits(plan: PlanTier | CanonicalPlanTier): PlanLimits {
  return PLAN_LIMITS[plan as PlanTier] ?? FREE_LIMITS;
}

export interface UserSubscriptionInfo {
  plan: PlanTier;
  canonicalPlan: CanonicalPlanTier;
  status: SubscriptionStatus;
  billingInterval?: string | null;
  cancelAtPeriodEnd?: boolean;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  entitlementCycleStart?: Date | null;
  entitlementCycleEnd?: Date | null;
  graceUntil?: Date | null;
}

export const DEFAULT_SUBSCRIPTION_INFO: UserSubscriptionInfo = {
  plan: "FREE",
  canonicalPlan: "FREE",
  status: "ACTIVE",
};

/**
 * Resolves the effective plan tier from a subscription record, respecting
 * cancellation-at-period-end, expiry, and disclosed renewal grace periods.
 */
export function resolveEffectivePlanTier(
  sub:
    | {
      plan?: PlanTier | string | null;
      status?: string | null;
      cancelAtPeriodEnd?: boolean | null;
      currentPeriodEnd?: Date | string | null;
      graceUntil?: Date | string | null;
    }
    | null
    | undefined,
  now: Date = new Date()
): PlanTier {
  if (!sub || !sub.plan) return "FREE";

  const status = (sub.status ?? "ACTIVE").toUpperCase();
  const periodEnd = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null;
  const graceUntil = sub.graceUntil ? new Date(sub.graceUntil) : null;
  const hasValidPeriodEnd = periodEnd && !Number.isNaN(periodEnd.getTime());
  const hasValidGrace = graceUntil && !Number.isNaN(graceUntil.getTime());

  if (status === "EXPIRED" || status === "PAUSED") {
    return "FREE";
  }

  if (status === "CANCELLED") {
    // Paid access continues through the paid-through date when scheduled for period-end cancellation
    if (sub.cancelAtPeriodEnd && hasValidPeriodEnd && periodEnd.getTime() > now.getTime()) {
      return sub.plan as PlanTier;
    }
    return "FREE";
  }

  if (status === "PAST_DUE") {
    if (hasValidGrace && graceUntil.getTime() > now.getTime()) {
      return sub.plan as PlanTier;
    }
    return "FREE";
  }

  // ACTIVE or TRIALING
  if (sub.plan !== "FREE" && hasValidPeriodEnd && periodEnd.getTime() <= now.getTime()) {
    if (hasValidGrace && graceUntil.getTime() > now.getTime()) {
      return sub.plan as PlanTier;
    }
    return "FREE";
  }

  return (sub.plan as PlanTier) ?? "FREE";
}

export function resolveEffectiveCanonicalTier(
  sub: Parameters<typeof resolveEffectivePlanTier>[0],
  now: Date = new Date()
): CanonicalPlanTier {
  return normalizeToCanonicalPlanTier(resolveEffectivePlanTier(sub, now));
}

/**
 * Resiliently fetches a user's subscription plan and lifecycle state.
 * Falls back cleanly to a minimal select if migration 15 columns are not
 * yet applied in a schema-drifted environment, and defaults to FREE on absence.
 */
export async function getUserSubscriptionPlan(userId: string): Promise<UserSubscriptionInfo> {
  if (!userId) {
    return DEFAULT_SUBSCRIPTION_INFO;
  }

  try {
    const record = await db.subscription.findUnique({
      where: { userId },
      select: {
        plan: true,
        status: true,
        billingInterval: true,
        cancelAtPeriodEnd: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
        entitlementCycleStart: true,
        entitlementCycleEnd: true,
        graceUntil: true,
      },
    });

    if (!record) {
      return DEFAULT_SUBSCRIPTION_INFO;
    }

    const effectiveTier = resolveEffectivePlanTier(record);
    return {
      plan: effectiveTier,
      canonicalPlan: normalizeToCanonicalPlanTier(effectiveTier),
      status: record.status ?? "ACTIVE",
      billingInterval: record.billingInterval ?? null,
      cancelAtPeriodEnd: record.cancelAtPeriodEnd ?? false,
      currentPeriodStart: record.currentPeriodStart ?? null,
      currentPeriodEnd: record.currentPeriodEnd ?? null,
      entitlementCycleStart: record.entitlementCycleStart ?? null,
      entitlementCycleEnd: record.entitlementCycleEnd ?? null,
      graceUntil: record.graceUntil ?? null,
    };
  } catch (primaryErr) {
    console.warn(
      `[plans:getUserSubscriptionPlan] Full subscription select failed for user "${userId}"; attempting minimal schema-compatible fallback.`,
      primaryErr
    );
    try {
      const minimal = await db.subscription.findUnique({
        where: { userId },
        select: { plan: true, status: true },
      });
      if (!minimal) return DEFAULT_SUBSCRIPTION_INFO;
      const effectiveTier = resolveEffectivePlanTier(minimal);
      return {
        plan: effectiveTier,
        canonicalPlan: normalizeToCanonicalPlanTier(effectiveTier),
        status: minimal.status ?? "ACTIVE",
      };
    } catch (err) {
      console.warn(
        `[plans:getUserSubscriptionPlan] Failed to retrieve subscription for user "${userId}". Falling back to FREE tier.`,
        err
      );
      return DEFAULT_SUBSCRIPTION_INFO;
    }
  }
}

export async function getUserPlanLimits(userId: string): Promise<PlanLimits> {
  const sub = await getUserSubscriptionPlan(userId);
  return getPlanLimits(resolveEffectivePlanTier(sub));
}
