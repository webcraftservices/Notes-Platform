import { db } from "@/lib/db";
import { getPlanLimits, getUserSubscriptionPlan, resolveEffectivePlanTier } from "@/lib/plans";

/**
 * Sums actual stored bytes across a user's non-deleted materials.
 * Storage capacity is determined strictly by the active subscription tier
 * (Free: 500 MB, Plus: 5 GB, Pro: 20 GB). Exam packs and transcription packs
 * do NOT expand storage capacity.
 */
export async function getStorageUsage(userId: string) {
  const [subscription, aggregate] = await Promise.all([
    getUserSubscriptionPlan(userId),
    db.material.aggregate({
      where: { ownerId: userId, deletedAt: null },
      _sum: { sizeBytes: true },
    }),
  ]);

  const effectiveTier = resolveEffectivePlanTier(subscription);
  const plan = getPlanLimits(effectiveTier);
  const usedBytes = aggregate._sum.sizeBytes ?? 0;

  return {
    plan,
    usedBytes,
    limitBytes: plan.storageBytes,
    percentUsed: Math.min(100, Math.round((usedBytes / plan.storageBytes) * 100)),
    remainingBytes: Math.max(0, plan.storageBytes - usedBytes),
    overLimit: usedBytes > plan.storageBytes,
  };
}
