/**
 * Authoritative Entitlement Engine, Durable Usage Ledger & Atomic Quota Reservations.
 *
 * Guarantees:
 *   1. Independent, source-linked resource buckets (SUBSCRIPTION, EXAM_PACK, TRANSCRIPTION_PACK).
 *   2. Additive stacking across active buckets with zero silent quota substitution or confiscation.
 *   3. Deterministic consumption priority:
 *      - AI notes, AI Tutor, quizzes, flashcard batches, materials:
 *        Exam packs (soonest expiry first, deterministic activatedAt/createdAt/id tie-breaker)
 *        -> Subscription monthly bucket.
 *      - Transcription:
 *        Purchased transcription packs (oldest purchase first / FIFO)
 *        -> Subscription monthly allowance.
 *   4. Annual subscriptions generate 1-month entitlement cycles, never a 12-month quota dump.
 *   5. Database-backed atomic reservations (`pg_advisory_xact_lock` + transactional bucket locks)
 *      preventing race conditions, negative balances, double consumption, and orphan locks.
 *   6. Durable append-only `EntitlementLedger` entries with idempotency keys.
 */

import type {
  EntitlementBucket,
  EntitlementResourceType,
  EntitlementSourceType,
  PlanTier,
  Prisma,
  QuotaReservation,
} from "@prisma/client";
import { db } from "@/lib/db";
import {
  CATALOG_VERSION,
  getProductById,
  getSubscriptionMonthlyGrants,
  normalizeToCanonicalPlanTier,
  type BillingProductId,
  type CanonicalPlanTier,
} from "@/lib/billing/catalog";
import { resolveEffectiveCanonicalTier, resolveEffectivePlanTier } from "@/lib/plans";

export interface ReservationAllocation {
  bucketId: string;
  sourceType: EntitlementSourceType;
  productId: string;
  reserved: number;
  consumed: number;
}

export interface BucketView {
  id: string;
  resourceType: EntitlementResourceType;
  sourceType: EntitlementSourceType;
  productId: string;
  productName: string;
  catalogVersion: string;
  purchaseOrderId: string | null;
  subscriptionId: string | null;
  cycleKey: string | null;
  priorityGroup: number;
  initialQuantity: number;
  remainingQuantity: number;
  reservedQuantity: number;
  availableQuantity: number;
  activatedAt: string;
  expiresAt: string | null;
  status: string;
}

export interface ResourceEntitlementSummary {
  resourceType: EntitlementResourceType;
  totalAvailable: number;
  subscriptionRemaining: number;
  subscriptionInitial: number;
  purchasedRemaining: number;
  reservedTotal: number;
  buckets: BucketView[];
}

export interface UserEntitlementSnapshot {
  userId: string;
  canonicalPlan: CanonicalPlanTier;
  rawPlan: PlanTier;
  subscriptionStatus: string;
  billingInterval: string | null;
  entitlementCycleStart: string;
  entitlementCycleEnd: string;
  resources: Record<EntitlementResourceType, ResourceEntitlementSummary>;
  activeExamPacks: Array<{
    purchaseOrderId: string | null;
    productId: string;
    name: string;
    activatedAt: string;
    expiresAt: string;
    buckets: BucketView[];
  }>;
  transcriptionPacks: Array<{
    purchaseOrderId: string | null;
    productId: string;
    name: string;
    activatedAt: string;
    initialMinutes: number;
    remainingMinutes: number;
    reservedMinutes: number;
  }>;
}

export class EntitlementQuotaExceededError extends Error {
  readonly status = 429;
  readonly code = "QUOTA_EXCEEDED";
  constructor(
    public readonly resourceType: EntitlementResourceType,
    public readonly required: number,
    public readonly available: number,
    public readonly canonicalPlan: CanonicalPlanTier,
    message?: string
  ) {
    super(
      message ??
        `You have exhausted your available ${formatResourceLabel(resourceType)} quota (${available} available, ${required} required).`
    );
    this.name = "EntitlementQuotaExceededError";
  }
}

export class EntitlementProductError extends Error {
  readonly status = 400;
  readonly code = "INVALID_ENTITLEMENT_PRODUCT";
  constructor(message: string) {
    super(message);
    this.name = "EntitlementProductError";
  }
}

export function formatResourceLabel(resourceType: EntitlementResourceType): string {
  switch (resourceType) {
    case "AI_NOTE":
      return "AI note generation";
    case "AI_TUTOR":
      return "AI Tutor message";
    case "AI_QUIZ":
      return "AI quiz generation";
    case "FLASHCARD_BATCH":
      return "flashcard batch generation";
    case "TRANSCRIPTION_SECONDS":
      return "transcription";
    case "MATERIAL_UPLOAD":
      return "material upload";
    case "AI_MATERIAL_QA":
      return "AI material Q&A";
    case "SEMANTIC_SEARCH":
      return "semantic search";
  }
}

export const ALL_ENTITLEMENT_RESOURCES: EntitlementResourceType[] = [
  "AI_NOTE",
  "AI_TUTOR",
  "AI_QUIZ",
  "FLASHCARD_BATCH",
  "TRANSCRIPTION_SECONDS",
  "MATERIAL_UPLOAD",
  "AI_MATERIAL_QA",
  "SEMANTIC_SEARCH",
];

/**
 * Adds `months` calendar months in UTC, clamping the day of month to the last
 * valid day of the target month (e.g., Jan 31 + 1 month -> Feb 28/29).
 */
export function addCalendarMonthsUtc(date: Date, months: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();
  const ms = date.getUTCMilliseconds();

  const targetMonthStart = new Date(Date.UTC(year, month, 1, hours, minutes, seconds, ms));
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetMonthStart.getUTCFullYear(), targetMonthStart.getUTCMonth() + 1, 0)
  ).getUTCDate();
  targetMonthStart.setUTCDate(Math.min(day, lastDayOfTargetMonth));
  return targetMonthStart;
}

export interface CycleWindow {
  cycleKey: string;
  cycleStart: Date;
  cycleEnd: Date;
  cycleIndex: number;
}

/**
 * Computes the active 1-month entitlement cycle window for a user.
 * - Paid monthly/annual subscriptions get 1-month cycles anchored to `currentPeriodStart`,
 *   clamped to `currentPeriodEnd`. Annual plans cycle monthly (0..11), NEVER dumping 12x quota.
 * - Free users (or expired subscriptions returned to Free) cycle on UTC calendar months.
 */
export function computeEntitlementCycleWindow(
  sub: {
    id?: string;
    plan?: PlanTier | string | null;
    status?: string | null;
    billingInterval?: string | null;
    cancelAtPeriodEnd?: boolean | null;
    currentPeriodStart?: Date | string | null;
    currentPeriodEnd?: Date | string | null;
    graceUntil?: Date | string | null;
  } | null | undefined,
  now: Date = new Date()
): { canonicalPlan: CanonicalPlanTier; window: CycleWindow } {
  const effectiveCanonical = resolveEffectiveCanonicalTier(sub, now);

  if (effectiveCanonical !== "FREE" && sub?.currentPeriodStart) {
    const periodStart = new Date(sub.currentPeriodStart);
    const periodEnd = sub.currentPeriodEnd
      ? new Date(sub.currentPeriodEnd)
      : addCalendarMonthsUtc(periodStart, sub.billingInterval === "year" ? 12 : 1);

    if (!Number.isNaN(periodStart.getTime()) && now.getTime() >= periodStart.getTime()) {
      const maxMonths = sub.billingInterval === "year" ? 12 : 1;
      for (let i = 0; i < maxMonths; i++) {
        const cStart = addCalendarMonthsUtc(periodStart, i);
        const rawEnd = addCalendarMonthsUtc(periodStart, i + 1);
        const cEnd = rawEnd.getTime() > periodEnd.getTime() ? periodEnd : rawEnd;
        if (now.getTime() >= cStart.getTime() && now.getTime() < cEnd.getTime()) {
          const anchorSec = Math.floor(periodStart.getTime() / 1000);
          return {
            canonicalPlan: effectiveCanonical,
            window: {
              cycleKey: `sub:${sub.id ?? "active"}:${effectiveCanonical}:p${anchorSec}:m${i}`,
              cycleStart: cStart,
              cycleEnd: cEnd,
              cycleIndex: i,
            },
          };
        }
      }
      // Within grace period slightly past currentPeriodEnd
      const graceEnd = sub.graceUntil ? new Date(sub.graceUntil) : null;
      if (graceEnd && graceEnd.getTime() > now.getTime()) {
        const anchorSec = Math.floor(periodStart.getTime() / 1000);
        return {
          canonicalPlan: effectiveCanonical,
          window: {
            cycleKey: `sub:${sub.id ?? "active"}:${effectiveCanonical}:p${anchorSec}:grace`,
            cycleStart: periodStart,
            cycleEnd: graceEnd,
            cycleIndex: maxMonths - 1,
          },
        };
      }
    }
  }

  // Fallback / FREE calendar-month cycle in UTC
  const cycleStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const cycleEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  const yyyyMm = `${cycleStart.getUTCFullYear()}-${String(cycleStart.getUTCMonth() + 1).padStart(2, "0")}`;
  return {
    canonicalPlan: effectiveCanonical === "FREE" ? "FREE" : effectiveCanonical,
    window: {
      cycleKey: effectiveCanonical === "FREE" ? `free:${yyyyMm}` : `sub:${sub?.id ?? "plan"}:${effectiveCanonical}:${yyyyMm}`,
      cycleStart,
      cycleEnd,
      cycleIndex: 0,
    },
  };
}

async function acquireUserEntitlementLock(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const raw = tx as unknown as {
    $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  };
  if (typeof raw.$executeRaw === "function") {
    await raw.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`entitlement:${userId}`}, 0))`;
  }
}

/**
 * Inserts an `EntitlementLedger` row inside `tx` without risking PostgreSQL `25P02`
 * aborted-transaction errors on duplicate `idempotencyKey` retries.
 */
export async function createLedgerEntryIdempotentTx(
  tx: Prisma.TransactionClient,
  data: Prisma.EntitlementLedgerUncheckedCreateInput
): Promise<void> {
  const delegate = tx.entitlementLedger as unknown as {
    createMany?: (args: {
      data: Prisma.EntitlementLedgerUncheckedCreateInput[];
      skipDuplicates?: boolean;
    }) => Promise<unknown>;
    findUnique?: (args: { where: { idempotencyKey: string }; select?: { id: boolean } }) => Promise<{ id: string } | null>;
    create: (args: { data: Prisma.EntitlementLedgerUncheckedCreateInput }) => Promise<unknown>;
  };

  if (typeof delegate.createMany === "function") {
    await delegate.createMany({ data: [data], skipDuplicates: true });
    return;
  }

  if (data.idempotencyKey && typeof delegate.findUnique === "function") {
    const existing = await delegate.findUnique({
      where: { idempotencyKey: data.idempotencyKey },
      select: { id: true },
    });
    if (existing) return;
  }

  await delegate.create({ data });
}

function parseAllocations(raw: unknown): ReservationAllocation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      bucketId: String(item.bucketId ?? ""),
      sourceType: (item.sourceType as EntitlementSourceType) ?? "SUBSCRIPTION",
      productId: String(item.productId ?? ""),
      reserved: Number(item.reserved ?? 0),
      consumed: Number(item.consumed ?? 0),
    }))
    .filter((a) => a.bucketId && a.reserved > 0);
}

/**
 * Reclaims any expired RESERVED quota reservations for a user inside an open transaction.
 */
export async function reclaimExpiredReservationsTx(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date = new Date()
): Promise<number> {
  const expired = await tx.quotaReservation.findMany({
    where: {
      userId,
      status: "RESERVED",
      expiresAt: { lte: now },
    },
  });

  let reclaimed = 0;
  for (const res of expired) {
    const updatedRes = await tx.quotaReservation.updateMany({
      where: { id: res.id, status: "RESERVED" },
      data: {
        status: "EXPIRED",
        releasedAt: now,
        failureReason: res.failureReason ?? "Reservation TTL expired before completion.",
      },
    });
    if (updatedRes.count === 0) continue;

    const allocations = parseAllocations(res.allocations);
    for (const alloc of allocations) {
      const bucket = await tx.entitlementBucket.findUnique({ where: { id: alloc.bucketId } });
      if (!bucket) continue;
      const nextReserved = Math.max(0, bucket.reservedQuantity - alloc.reserved);
      const isInactive = bucket.status === "EXPIRED" || bucket.status === "REVOKED";
      const settleDrop = isInactive ? Math.min(bucket.remainingQuantity, alloc.reserved) : 0;
      const nextRemaining = Math.max(0, bucket.remainingQuantity - settleDrop);
      await tx.entitlementBucket.update({
        where: { id: bucket.id },
        data: {
          reservedQuantity: nextReserved,
          ...(settleDrop > 0 ? { remainingQuantity: nextRemaining } : {}),
        },
      });

      await createLedgerEntryIdempotentTx(tx, {
        userId,
        resourceType: res.resourceType,
        eventType: isInactive ? "EXPIRATION" : "RECOVERY",
        status: "APPLIED",
        quantityDelta: settleDrop > 0 ? -settleDrop : 0,
        bucketId: bucket.id,
        entitlementSource: bucket.sourceType,
        productId: bucket.productId,
        reservationId: res.id,
        requestId: res.requestId,
        jobId: res.jobId,
        reason: isInactive
          ? "Settled expired reservation on already-expired bucket"
          : "Reclaimed expired quota reservation",
        idempotencyKey: `recover-exp:${res.id}:${bucket.id}`,
      });
    }
    reclaimed += 1;
  }

  return reclaimed;
}

/**
 * Expires any ACTIVE buckets whose `expiresAt <= now` and logs idempotent
 * `EXPIRATION` ledger events. Never touches non-expiring transcription packs
 * (`expiresAt === null`) or other still-active buckets.
 */
export async function expireElapsedBucketsTx(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date = new Date()
): Promise<number> {
  const expiredBuckets = await tx.entitlementBucket.findMany({
    where: {
      userId,
      status: "ACTIVE",
      expiresAt: { not: null, lte: now },
    },
  });

  let count = 0;
  for (const bucket of expiredBuckets) {
    const unreserved = Math.max(0, bucket.remainingQuantity - bucket.reservedQuantity);
    const nextRemaining = Math.max(0, bucket.remainingQuantity - unreserved);
    const updated = await tx.entitlementBucket.updateMany({
      where: { id: bucket.id, status: "ACTIVE" },
      data: {
        status: "EXPIRED",
        remainingQuantity: nextRemaining,
      },
    });
    if (updated.count === 0) continue;

    if (unreserved > 0) {
      await createLedgerEntryIdempotentTx(tx, {
        userId,
        resourceType: bucket.resourceType,
        eventType: "EXPIRATION",
        status: "APPLIED",
        quantityDelta: -unreserved,
        bucketId: bucket.id,
        entitlementSource: bucket.sourceType,
        productId: bucket.productId,
        purchaseOrderId: bucket.purchaseOrderId,
        subscriptionId: bucket.subscriptionId,
        expiresAt: bucket.expiresAt,
        reason: `${bucket.sourceType} bucket expired at ${bucket.expiresAt?.toISOString() ?? "now"}`,
        idempotencyKey: `expire:${bucket.id}`,
      });
    }
    count += 1;
  }

  return count;
}

/**
 * Ensures the user's current subscription lifecycle state and monthly subscription
 * entitlement buckets are up-to-date, idempotently inside `tx`.
 *
 * Also handles:
 * - Returning expired paid subscriptions to FREE without destroying purchased credits.
 * - Applying scheduled downgrades (`pendingPlan`) when `currentPeriodEnd` elapses.
 * - Superseding prior-tier subscription buckets when a user upgrades mid-cycle.
 * - Provisioning monthly cycles for annual subscriptions (1 month at a time).
 */
export async function ensureCurrentEntitlementCycleTx(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date = new Date()
): Promise<{
  canonicalPlan: CanonicalPlanTier;
  rawPlan: PlanTier;
  subscriptionStatus: string;
  billingInterval: string | null;
  window: CycleWindow;
}> {
  await acquireUserEntitlementLock(tx, userId);
  await reclaimExpiredReservationsTx(tx, userId, now);
  await expireElapsedBucketsTx(tx, userId, now);

  let sub = await tx.subscription.findUnique({ where: { userId } });

  // Handle period expiration & scheduled downgrades safely
  if (sub && sub.plan !== "FREE" && sub.currentPeriodEnd && sub.currentPeriodEnd.getTime() <= now.getTime()) {
    const inGrace = Boolean(sub.graceUntil && sub.graceUntil.getTime() > now.getTime());
    if (!inGrace && (sub.status === "ACTIVE" || sub.status === "PAST_DUE" || sub.status === "CANCELLED" || sub.status === "TRIALING")) {
      if (sub.pendingPlan && sub.pendingPlan !== "FREE" && sub.status !== "CANCELLED") {
        // Scheduled downgrade transition
        const nextInterval = sub.pendingBillingInterval ?? sub.billingInterval ?? "month";
        const nextEnd = addCalendarMonthsUtc(now, nextInterval === "year" ? 12 : 1);
        sub = await tx.subscription.update({
          where: { id: sub.id },
          data: {
            plan: sub.pendingPlan,
            billingInterval: nextInterval,
            pendingPlan: null,
            pendingBillingInterval: null,
            currentPeriodStart: now,
            currentPeriodEnd: nextEnd,
            entitlementCycleStart: now,
            entitlementCycleEnd: addCalendarMonthsUtc(now, 1),
          },
        });
      } else {
        // Paid subscription period ended without renewal -> return to FREE entitlements
        const nextStatus = sub.status === "CANCELLED" ? "CANCELLED" : "EXPIRED";
        sub = await tx.subscription.update({
          where: { id: sub.id },
          data: {
            plan: "FREE",
            status: nextStatus,
            cancelAtPeriodEnd: false,
            pendingPlan: null,
            pendingBillingInterval: null,
          },
        });
      }
    }
  }

  const rawPlan = resolveEffectivePlanTier(sub, now);
  const { canonicalPlan, window } = computeEntitlementCycleWindow(sub, now);

  // Sync entitlementCycleStart/End on Subscription row when present and changed
  if (sub && sub.id) {
    const needsCycleUpdate =
      !sub.entitlementCycleStart ||
      !sub.entitlementCycleEnd ||
      sub.entitlementCycleStart.getTime() !== window.cycleStart.getTime() ||
      sub.entitlementCycleEnd.getTime() !== window.cycleEnd.getTime();
    if (needsCycleUpdate) {
      await tx.subscription.update({
        where: { id: sub.id },
        data: {
          entitlementCycleStart: window.cycleStart,
          entitlementCycleEnd: window.cycleEnd,
        },
      });
    }
  }

  // Expire any stale active SUBSCRIPTION buckets from a different cycleKey (e.g. upgrade or month boundary)
  const activeSubBuckets = await tx.entitlementBucket.findMany({
    where: {
      userId,
      sourceType: "SUBSCRIPTION",
      status: "ACTIVE",
    },
  });
  for (const b of activeSubBuckets) {
    if (b.cycleKey !== window.cycleKey) {
      const unreserved = Math.max(0, b.remainingQuantity - b.reservedQuantity);
      const nextRemaining = Math.max(0, b.remainingQuantity - unreserved);
      await tx.entitlementBucket.updateMany({
        where: { id: b.id, status: "ACTIVE" },
        data: { status: "EXPIRED", remainingQuantity: nextRemaining },
      });
      if (unreserved > 0) {
        await createLedgerEntryIdempotentTx(tx, {
          userId,
          resourceType: b.resourceType,
          eventType: "EXPIRATION",
          status: "APPLIED",
          quantityDelta: -unreserved,
          bucketId: b.id,
          entitlementSource: "SUBSCRIPTION",
          productId: b.productId,
          subscriptionId: b.subscriptionId,
          reason: `Superseded subscription cycle (${b.cycleKey ?? "unknown"} -> ${window.cycleKey})`,
          idempotencyKey: `supersede:${b.id}:${window.cycleKey}`,
        });
      }
    }
  }

  // Provision current cycle's SUBSCRIPTION buckets idempotently
  const productId: BillingProductId =
    canonicalPlan === "FREE"
      ? "sub_free"
      : canonicalPlan === "PLUS"
        ? sub?.billingInterval === "year"
          ? "sub_plus_annual"
          : "sub_plus_monthly"
        : sub?.billingInterval === "year"
          ? "sub_pro_annual"
          : "sub_pro_monthly";

  const grants = getSubscriptionMonthlyGrants(canonicalPlan);
  for (const [resourceKey, qty] of Object.entries(grants)) {
    if (typeof qty !== "number" || qty <= 0) continue;
    const resourceType = resourceKey as EntitlementResourceType;
    const grantKey = `sub-bucket:${userId}:${window.cycleKey}:${resourceType}`;

    const existing = await tx.entitlementBucket.findUnique({ where: { grantKey } });
    if (!existing) {
      const created = await tx.entitlementBucket.create({
        data: {
          userId,
          resourceType,
          sourceType: "SUBSCRIPTION",
          productId,
          catalogVersion: CATALOG_VERSION,
          subscriptionId: sub?.id ?? null,
          cycleKey: window.cycleKey,
          priorityGroup: 2,
          initialQuantity: qty,
          remainingQuantity: qty,
          reservedQuantity: 0,
          activatedAt: window.cycleStart,
          expiresAt: window.cycleEnd,
          status: "ACTIVE",
          grantKey,
        },
      });
      await createLedgerEntryIdempotentTx(tx, {
        userId,
        resourceType,
        eventType: window.cycleIndex > 0 ? "RENEWAL_GRANT" : "SUBSCRIPTION_GRANT",
        status: "APPLIED",
        quantityDelta: qty,
        bucketId: created.id,
        entitlementSource: "SUBSCRIPTION",
        productId,
        subscriptionId: sub?.id ?? null,
        expiresAt: window.cycleEnd,
        reason: `${canonicalPlan} monthly entitlement cycle (${window.cycleKey})`,
        idempotencyKey: `grant:${grantKey}`,
      });
    }
  }

  return {
    canonicalPlan,
    rawPlan,
    subscriptionStatus: sub?.status ?? "ACTIVE",
    billingInterval: sub?.billingInterval ?? null,
    window,
  };
}

/**
 * Grants independent entitlement buckets for a verified one-time purchase
 * (EXAM_PACK or TRANSCRIPTION_PACK) idempotently inside `tx`.
 *
 * Enforces strict product boundaries:
 * - Exam packs grant ONLY their listed AI/material quotas with exact expiry
 *   (72h / 7d / 14d), NEVER transcription or subscription tier upgrades.
 * - Transcription packs grant ONLY `TRANSCRIPTION_SECONDS` with `expiresAt = null`,
 *   NEVER AI credits or subscription benefits.
 */
export async function grantOneTimePurchaseEntitlementsTx(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    purchaseOrderId: string;
    productId: string;
    activatedAt?: Date;
  }
): Promise<{ grantedBuckets: EntitlementBucket[]; alreadyGranted: boolean }> {
  const product = getProductById(input.productId);
  if (!product || product.kind === "SUBSCRIPTION") {
    throw new EntitlementProductError(`Product "${input.productId}" is not a one-time entitlement pack.`);
  }

  await acquireUserEntitlementLock(tx, input.userId);

  const po = await tx.purchaseOrder.findUnique({ where: { id: input.purchaseOrderId } });
  if (!po || po.userId !== input.userId) {
    throw new EntitlementProductError("PurchaseOrder not found for entitlement grant.");
  }

  if (po.status === "ENTITLEMENT_GRANTED") {
    const existingBuckets = await tx.entitlementBucket.findMany({
      where: { purchaseOrderId: po.id },
    });
    return { grantedBuckets: existingBuckets, alreadyGranted: true };
  }

  const activatedAt = input.activatedAt ?? new Date();
  const expiresAt =
    product.kind === "EXAM_PACK" && typeof product.durationMs === "number"
      ? new Date(activatedAt.getTime() + product.durationMs)
      : null;

  const sourceType: EntitlementSourceType =
    product.kind === "EXAM_PACK" ? "EXAM_PACK" : "TRANSCRIPTION_PACK";

  const grantedBuckets: EntitlementBucket[] = [];

  for (const [resKey, qty] of Object.entries(product.grants)) {
    if (typeof qty !== "number" || qty <= 0) continue;
    const resourceType = resKey as EntitlementResourceType;

    // Strict commercial boundary guards
    if (product.kind === "EXAM_PACK" && resourceType === "TRANSCRIPTION_SECONDS") {
      continue;
    }
    if (product.kind === "TRANSCRIPTION_PACK" && resourceType !== "TRANSCRIPTION_SECONDS") {
      continue;
    }

    const grantKey = `purchase:${po.id}:${resourceType}`;
    let bucket = await tx.entitlementBucket.findUnique({ where: { grantKey } });
    if (!bucket) {
      bucket = await tx.entitlementBucket.create({
        data: {
          userId: input.userId,
          resourceType,
          sourceType,
          productId: product.id,
          catalogVersion: product.catalogVersion,
          purchaseOrderId: po.id,
          priorityGroup: 1,
          initialQuantity: qty,
          remainingQuantity: qty,
          reservedQuantity: 0,
          activatedAt,
          expiresAt,
          status: "ACTIVE",
          grantKey,
          metadata: {
            productName: product.name,
            durationLabel: product.durationLabel ?? null,
          },
        },
      });

      await createLedgerEntryIdempotentTx(tx, {
        userId: input.userId,
        resourceType,
        eventType: "PURCHASE_GRANT",
        status: "APPLIED",
        quantityDelta: qty,
        bucketId: bucket.id,
        entitlementSource: sourceType,
        productId: product.id,
        purchaseOrderId: po.id,
        expiresAt,
        reason: `Verified purchase of ${product.name}`,
        idempotencyKey: `grant:${grantKey}`,
      });
    }
    grantedBuckets.push(bucket);
  }

  await tx.purchaseOrder.update({
    where: { id: po.id },
    data: {
      status: "ENTITLEMENT_GRANTED",
      grantedAt: activatedAt,
    },
  });

  return { grantedBuckets, alreadyGranted: false };
}

/**
 * Sorts eligible buckets in deterministic mandatory consumption order:
 * - For `TRANSCRIPTION_SECONDS`:
 *   1. `priorityGroup ASC` (Purchased transcription packs `1` before Subscription `2`)
 *   2. `activatedAt ASC`, `createdAt ASC`, `id ASC` (oldest purchased pack first — FIFO)
 * - For all other resources (AI notes, AI Tutor, quizzes, flashcards, materials):
 *   1. `priorityGroup ASC` (Exam packs `1` before Subscription `2`)
 *   2. `expiresAt ASC` (soonest expiring exam pack first; nulls last)
 *   3. `activatedAt ASC`, `createdAt ASC`, `id ASC` (deterministic tie-breaker)
 */
export function sortBucketsForConsumption<
  T extends {
    id: string;
    priorityGroup: number;
    expiresAt: Date | null;
    activatedAt: Date;
    createdAt: Date;
  },
>(buckets: T[], resourceType: EntitlementResourceType): T[] {
  return [...buckets].sort((a, b) => {
    if (a.priorityGroup !== b.priorityGroup) {
      return a.priorityGroup - b.priorityGroup;
    }
    if (resourceType !== "TRANSCRIPTION_SECONDS") {
      const aExp = a.expiresAt ? a.expiresAt.getTime() : Number.POSITIVE_INFINITY;
      const bExp = b.expiresAt ? b.expiresAt.getTime() : Number.POSITIVE_INFINITY;
      if (aExp !== bExp) {
        return aExp - bExp;
      }
    }
    const aAct = a.activatedAt.getTime();
    const bAct = b.activatedAt.getTime();
    if (aAct !== bAct) return aAct - bAct;
    const aCreated = a.createdAt.getTime();
    const bCreated = b.createdAt.getTime();
    if (aCreated !== bCreated) return aCreated - bCreated;
    return a.id.localeCompare(b.id);
  });
}

export interface ReserveQuotaInput {
  userId: string;
  resourceType: EntitlementResourceType;
  quantity: number;
  operationId: string;
  requestId?: string;
  jobId?: string;
  ttlMs?: number;
  provider?: string;
  model?: string;
  estimatedCostUsd?: number;
}

/**
 * Atomically reserves `quantity` units of `resourceType` across eligible buckets
 * in mandatory priority order. Safe under concurrent load via PostgreSQL
 * per-user advisory locks and idempotent via unique `operationId`.
 */
export async function reserveQuota(input: ReserveQuotaInput): Promise<QuotaReservation> {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    throw new Error(`Invalid quota reservation quantity: ${input.quantity}`);
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? 15 * 60 * 1000));

  return db.$transaction(async (tx) => {
    const existing = await tx.quotaReservation.findUnique({
      where: { operationId: input.operationId },
    });
    if (existing) {
      return existing;
    }

    const cycleState = await ensureCurrentEntitlementCycleTx(tx, input.userId, now);

    const candidateBuckets = await tx.entitlementBucket.findMany({
      where: {
        userId: input.userId,
        resourceType: input.resourceType,
        status: "ACTIVE",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });

    const sorted = sortBucketsForConsumption(candidateBuckets, input.resourceType);
    let totalAvailable = 0;
    for (const b of sorted) {
      totalAvailable += Math.max(0, b.remainingQuantity - b.reservedQuantity);
    }

    if (totalAvailable < input.quantity) {
      throw new EntitlementQuotaExceededError(
        input.resourceType,
        input.quantity,
        totalAvailable,
        cycleState.canonicalPlan
      );
    }

    let remainingToReserve = input.quantity;
    const allocations: ReservationAllocation[] = [];

    for (const bucket of sorted) {
      if (remainingToReserve <= 0) break;
      const avail = Math.max(0, bucket.remainingQuantity - bucket.reservedQuantity);
      if (avail <= 0) continue;

      const take = Math.min(avail, remainingToReserve);
      await tx.entitlementBucket.update({
        where: { id: bucket.id },
        data: {
          reservedQuantity: bucket.reservedQuantity + take,
        },
      });
      allocations.push({
        bucketId: bucket.id,
        sourceType: bucket.sourceType,
        productId: bucket.productId,
        reserved: take,
        consumed: 0,
      });
      remainingToReserve -= take;
    }

    const reservation = await tx.quotaReservation.create({
      data: {
        userId: input.userId,
        resourceType: input.resourceType,
        operationId: input.operationId,
        requestId: input.requestId ?? null,
        jobId: input.jobId ?? null,
        status: "RESERVED",
        totalReserved: input.quantity,
        totalConsumed: 0,
        allocations: JSON.parse(JSON.stringify(allocations)),
        provider: input.provider ?? null,
        model: input.model ?? null,
        estimatedCostUsd: input.estimatedCostUsd ?? null,
        expiresAt,
      },
    });

    for (const alloc of allocations) {
      await createLedgerEntryIdempotentTx(tx, {
        userId: input.userId,
        resourceType: input.resourceType,
        eventType: "RESERVATION",
        status: "PENDING",
        quantityDelta: 0,
        bucketId: alloc.bucketId,
        entitlementSource: alloc.sourceType,
        productId: alloc.productId,
        reservationId: reservation.id,
        requestId: input.requestId ?? null,
        jobId: input.jobId ?? null,
        provider: input.provider ?? null,
        model: input.model ?? null,
        estimatedCostUsd: input.estimatedCostUsd ?? null,
        reason: `Reserved ${alloc.reserved} unit(s) for ${input.operationId}`,
        idempotencyKey: `reserve:${reservation.id}:${alloc.bucketId}`,
      });
    }

    return reservation;
  });
}

export interface FinalizeReservationInput {
  reservationId?: string;
  operationId?: string;
  actualQuantity?: number;
  provider?: string;
  model?: string;
  tokensInput?: number;
  tokensOutput?: number;
  estimatedCostUsd?: number;
  actualCostUsd?: number;
  reason?: string;
}

/**
 * Finalizes a `RESERVED` quota reservation, committing consumption to the
 * allocated buckets and recording immutable `CONSUMPTION` ledger entries.
 * Idempotent: finalizing an already-`FINALIZED` reservation is a safe no-op.
 */
export async function finalizeReservation(
  input: FinalizeReservationInput
): Promise<QuotaReservation | null> {
  const now = new Date();
  return db.$transaction(async (tx) => {
    const reservation = input.reservationId
      ? await tx.quotaReservation.findUnique({ where: { id: input.reservationId } })
      : input.operationId
        ? await tx.quotaReservation.findUnique({ where: { operationId: input.operationId } })
        : null;
    if (!reservation) return null;

    await acquireUserEntitlementLock(tx, reservation.userId);

    const fresh = await tx.quotaReservation.findUnique({ where: { id: reservation.id } });
    if (!fresh) return null;
    if (fresh.status === "FINALIZED") return fresh;
    if (fresh.status !== "RESERVED") return fresh;

    const targetConsume =
      typeof input.actualQuantity === "number" && Number.isFinite(input.actualQuantity) && input.actualQuantity >= 0
        ? Math.min(fresh.totalReserved, Math.round(input.actualQuantity))
        : fresh.totalReserved;

    const allocations = parseAllocations(fresh.allocations);
    let remainingToConsume = targetConsume;
    const updatedAllocations: ReservationAllocation[] = [];

    for (const alloc of allocations) {
      const consumeFromThis = Math.min(alloc.reserved, remainingToConsume);
      remainingToConsume -= consumeFromThis;

      const bucket = await tx.entitlementBucket.findUnique({ where: { id: alloc.bucketId } });
      const isInactive =
        bucket?.status === "EXPIRED" || bucket?.status === "REVOKED";
      const unconsumedRelease = alloc.reserved - consumeFromThis;
      const settleInactiveDrop = isInactive ? unconsumedRelease : 0;

      if (bucket) {
        const nextRemaining = Math.max(
          0,
          bucket.remainingQuantity - consumeFromThis - settleInactiveDrop
        );
        const nextReserved = Math.max(0, bucket.reservedQuantity - alloc.reserved);
        const nextStatus =
          bucket.status === "ACTIVE" && nextRemaining === 0 && nextReserved === 0
            ? "EXHAUSTED"
            : bucket.status;
        await tx.entitlementBucket.update({
          where: { id: bucket.id },
          data: {
            remainingQuantity: nextRemaining,
            reservedQuantity: nextReserved,
            status: nextStatus,
          },
        });
      }

      updatedAllocations.push({
        ...alloc,
        consumed: consumeFromThis,
      });

      if (consumeFromThis > 0) {
        await createLedgerEntryIdempotentTx(tx, {
          userId: fresh.userId,
          resourceType: fresh.resourceType,
          eventType: "CONSUMPTION",
          status: "APPLIED",
          quantityDelta: -consumeFromThis,
          bucketId: alloc.bucketId,
          entitlementSource: alloc.sourceType,
          productId: alloc.productId,
          reservationId: fresh.id,
          requestId: fresh.requestId,
          jobId: fresh.jobId,
          provider: input.provider ?? fresh.provider,
          model: input.model ?? fresh.model,
          tokensInput: input.tokensInput ?? null,
          tokensOutput: input.tokensOutput ?? null,
          estimatedCostUsd: input.estimatedCostUsd ?? fresh.estimatedCostUsd,
          actualCostUsd: input.actualCostUsd ?? fresh.actualCostUsd,
          reason: input.reason ?? `Finalized ${fresh.operationId}`,
          idempotencyKey: `consume:${fresh.id}:${alloc.bucketId}`,
        });
      }

      if (unconsumedRelease > 0) {
        await createLedgerEntryIdempotentTx(tx, {
          userId: fresh.userId,
          resourceType: fresh.resourceType,
          eventType: isInactive ? "EXPIRATION" : "RELEASE",
          status: "APPLIED",
          quantityDelta: settleInactiveDrop > 0 ? -settleInactiveDrop : 0,
          bucketId: alloc.bucketId,
          entitlementSource: alloc.sourceType,
          productId: alloc.productId,
          reservationId: fresh.id,
          requestId: fresh.requestId,
          jobId: fresh.jobId,
          reason: isInactive
            ? `Expired ${unconsumedRelease} unused unit(s) after bucket expiry`
            : `Released ${unconsumedRelease} unused reserved unit(s)`,
          idempotencyKey: `release-diff:${fresh.id}:${alloc.bucketId}`,
        });
      }
    }

    return tx.quotaReservation.update({
      where: { id: fresh.id },
      data: {
        status: "FINALIZED",
        totalConsumed: targetConsume,
        allocations: JSON.parse(JSON.stringify(updatedAllocations)),
        provider: input.provider ?? fresh.provider,
        model: input.model ?? fresh.model,
        estimatedCostUsd: input.estimatedCostUsd ?? fresh.estimatedCostUsd,
        actualCostUsd: input.actualCostUsd ?? fresh.actualCostUsd,
        finalizedAt: now,
      },
    });
  });
}

export interface ReleaseReservationInput {
  reservationId?: string;
  operationId?: string;
  reason: string;
  providerCostIncurred?: boolean;
  provider?: string;
  model?: string;
  tokensInput?: number;
  tokensOutput?: number;
  estimatedCostUsd?: number;
}

/**
 * Releases a `RESERVED` quota reservation back to its source buckets when an
 * operation fails before completion, without consuming user quota.
 * If provider costs were incurred despite user-visible failure, records a
 * reconciled `ProviderCostEvent` so provider expenses remain accurately tracked.
 */
export async function releaseReservation(
  input: ReleaseReservationInput
): Promise<QuotaReservation | null> {
  const now = new Date();
  return db.$transaction(async (tx) => {
    const reservation = input.reservationId
      ? await tx.quotaReservation.findUnique({ where: { id: input.reservationId } })
      : input.operationId
        ? await tx.quotaReservation.findUnique({ where: { operationId: input.operationId } })
        : null;
    if (!reservation) return null;

    await acquireUserEntitlementLock(tx, reservation.userId);

    const fresh = await tx.quotaReservation.findUnique({ where: { id: reservation.id } });
    if (!fresh) return null;
    if (fresh.status === "RELEASED" || fresh.status === "FINALIZED" || fresh.status === "EXPIRED") {
      return fresh;
    }

    const allocations = parseAllocations(fresh.allocations);
    for (const alloc of allocations) {
      const bucket = await tx.entitlementBucket.findUnique({ where: { id: alloc.bucketId } });
      const isInactive =
        bucket?.status === "EXPIRED" || bucket?.status === "REVOKED";
      const settleDrop = bucket && isInactive ? Math.min(bucket.remainingQuantity, alloc.reserved) : 0;

      if (bucket) {
        await tx.entitlementBucket.update({
          where: { id: bucket.id },
          data: {
            reservedQuantity: Math.max(0, bucket.reservedQuantity - alloc.reserved),
            ...(settleDrop > 0
              ? { remainingQuantity: Math.max(0, bucket.remainingQuantity - settleDrop) }
              : {}),
          },
        });
      }

      await createLedgerEntryIdempotentTx(tx, {
        userId: fresh.userId,
        resourceType: fresh.resourceType,
        eventType: isInactive ? "EXPIRATION" : "RELEASE",
        status: "APPLIED",
        quantityDelta: settleDrop > 0 ? -settleDrop : 0,
        bucketId: alloc.bucketId,
        entitlementSource: alloc.sourceType,
        productId: alloc.productId,
        reservationId: fresh.id,
        requestId: fresh.requestId,
        jobId: fresh.jobId,
        provider: input.provider ?? fresh.provider,
        model: input.model ?? fresh.model,
        tokensInput: input.tokensInput ?? null,
        tokensOutput: input.tokensOutput ?? null,
        estimatedCostUsd: input.estimatedCostUsd ?? fresh.estimatedCostUsd,
        reason: input.reason,
        idempotencyKey: `release:${fresh.id}:${alloc.bucketId}`,
      });
    }

    if (input.providerCostIncurred && (input.estimatedCostUsd || input.tokensInput || input.tokensOutput)) {
      await tx.providerCostEvent.create({
        data: {
          userId: fresh.userId,
          resourceType: fresh.resourceType,
          entitlementSource: allocations[0]?.sourceType ?? null,
          operation: fresh.operationId,
          provider: input.provider ?? fresh.provider ?? "unknown",
          model: input.model ?? fresh.model ?? null,
          jobId: fresh.jobId,
          requestId: fresh.requestId,
          reservationId: fresh.id,
          tokensInput: input.tokensInput ?? null,
          tokensOutput: input.tokensOutput ?? null,
          success: false,
          estimatedCostUsd: input.estimatedCostUsd ?? 0,
          costSource: "ESTIMATED",
          errorCategory: "provider_charge_on_released_operation",
        },
      });
    }

    return tx.quotaReservation.update({
      where: { id: fresh.id },
      data: {
        status: "RELEASED",
        failureReason: input.reason,
        releasedAt: now,
      },
    });
  });
}

/**
 * Returns the complete authoritative entitlement snapshot for a user, ensuring
 * current cycles, expiries, and stale reservation reclaims are settled first.
 */
export async function getUserEntitlementSnapshot(
  userId: string,
  now: Date = new Date()
): Promise<UserEntitlementSnapshot> {
  return db.$transaction(async (tx) => {
    const cycleState = await ensureCurrentEntitlementCycleTx(tx, userId, now);

    const allBuckets = await tx.entitlementBucket.findMany({
      where: {
        userId,
        status: "ACTIVE",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ priorityGroup: "asc" }, { expiresAt: "asc" }, { activatedAt: "asc" }, { id: "asc" }],
    });

    const resources = {} as Record<EntitlementResourceType, ResourceEntitlementSummary>;
    for (const resType of ALL_ENTITLEMENT_RESOURCES) {
      const ofType = sortBucketsForConsumption(
        allBuckets.filter((b) => b.resourceType === resType),
        resType
      );
      let totalAvailable = 0;
      let subscriptionRemaining = 0;
      let subscriptionInitial = 0;
      let purchasedRemaining = 0;
      let reservedTotal = 0;

      const views: BucketView[] = ofType.map((b) => {
        const available = Math.max(0, b.remainingQuantity - b.reservedQuantity);
        totalAvailable += available;
        reservedTotal += b.reservedQuantity;
        if (b.sourceType === "SUBSCRIPTION") {
          subscriptionRemaining += available;
          subscriptionInitial += b.initialQuantity;
        } else {
          purchasedRemaining += available;
        }
        const prod = getProductById(b.productId);
        return {
          id: b.id,
          resourceType: b.resourceType,
          sourceType: b.sourceType,
          productId: b.productId,
          productName: prod?.name ?? b.productId,
          catalogVersion: b.catalogVersion,
          purchaseOrderId: b.purchaseOrderId,
          subscriptionId: b.subscriptionId,
          cycleKey: b.cycleKey,
          priorityGroup: b.priorityGroup,
          initialQuantity: b.initialQuantity,
          remainingQuantity: b.remainingQuantity,
          reservedQuantity: b.reservedQuantity,
          availableQuantity: available,
          activatedAt: b.activatedAt.toISOString(),
          expiresAt: b.expiresAt ? b.expiresAt.toISOString() : null,
          status: b.status,
        };
      });

      resources[resType] = {
        resourceType: resType,
        totalAvailable,
        subscriptionRemaining,
        subscriptionInitial,
        purchasedRemaining,
        reservedTotal,
        buckets: views,
      };
    }

    // Group active Exam Packs by purchaseOrderId (or bucket group)
    const examPackMap = new Map<
      string,
      {
        purchaseOrderId: string | null;
        productId: string;
        name: string;
        activatedAt: string;
        expiresAt: string;
        buckets: BucketView[];
      }
    >();
    for (const resType of ALL_ENTITLEMENT_RESOURCES) {
      for (const b of resources[resType].buckets) {
        if (b.sourceType !== "EXAM_PACK") continue;
        const key = b.purchaseOrderId ?? `${b.productId}:${b.activatedAt}`;
        const existing = examPackMap.get(key);
        if (existing) {
          existing.buckets.push(b);
        } else {
          examPackMap.set(key, {
            purchaseOrderId: b.purchaseOrderId,
            productId: b.productId,
            name: b.productName,
            activatedAt: b.activatedAt,
            expiresAt: b.expiresAt ?? b.activatedAt,
            buckets: [b],
          });
        }
      }
    }

    const transcriptionPacks = resources.TRANSCRIPTION_SECONDS.buckets
      .filter((b) => b.sourceType === "TRANSCRIPTION_PACK")
      .map((b) => ({
        purchaseOrderId: b.purchaseOrderId,
        productId: b.productId,
        name: b.productName,
        activatedAt: b.activatedAt,
        initialMinutes: Math.round(b.initialQuantity / 60),
        remainingMinutes: Math.floor(b.availableQuantity / 60),
        reservedMinutes: Math.ceil(b.reservedQuantity / 60),
      }));

    return {
      userId,
      canonicalPlan: cycleState.canonicalPlan,
      rawPlan: cycleState.rawPlan,
      subscriptionStatus: cycleState.subscriptionStatus,
      billingInterval: cycleState.billingInterval,
      entitlementCycleStart: cycleState.window.cycleStart.toISOString(),
      entitlementCycleEnd: cycleState.window.cycleEnd.toISOString(),
      resources,
      activeExamPacks: Array.from(examPackMap.values()).sort((a, b) =>
        a.expiresAt.localeCompare(b.expiresAt)
      ),
      transcriptionPacks,
    };
  });
}

/**
 * Reconciles a user's `EntitlementBucket` remaining balances against the
 * `EntitlementLedger` sum (`SUBSCRIPTION_GRANT`, `RENEWAL_GRANT`, `PURCHASE_GRANT`,
 * `CONSUMPTION`, `EXPIRATION`, `REFUND_ADJUSTMENT`, `CHARGEBACK_ADJUSTMENT`,
 * `ADMIN_ADJUSTMENT`, `RECONCILIATION`) to detect any drift.
 */
export async function reconcileUserLedger(userId: string): Promise<{
  balanced: boolean;
  discrepancies: Array<{
    bucketId: string;
    resourceType: EntitlementResourceType;
    bucketRemaining: number;
    ledgerSum: number;
  }>;
}> {
  const [buckets, ledgerRows] = await Promise.all([
    db.entitlementBucket.findMany({ where: { userId } }),
    db.entitlementLedger.findMany({
      where: { userId, status: "APPLIED", bucketId: { not: null } },
    }),
  ]);

  const ledgerByBucket = new Map<string, number>();
  for (const row of ledgerRows) {
    if (!row.bucketId) continue;
    ledgerByBucket.set(row.bucketId, (ledgerByBucket.get(row.bucketId) ?? 0) + row.quantityDelta);
  }

  const discrepancies: Array<{
    bucketId: string;
    resourceType: EntitlementResourceType;
    bucketRemaining: number;
    ledgerSum: number;
  }> = [];

  for (const b of buckets) {
    const ledgerSum = ledgerByBucket.get(b.id) ?? 0;
    const effectiveRemaining = b.status === "EXPIRED" || b.status === "REVOKED" ? 0 : b.remainingQuantity;
    if (effectiveRemaining !== ledgerSum) {
      discrepancies.push({
        bucketId: b.id,
        resourceType: b.resourceType,
        bucketRemaining: effectiveRemaining,
        ledgerSum,
      });
    }
  }

  return {
    balanced: discrepancies.length === 0,
    discrepancies,
  };
}

/**
 * Safely invokes `reserveAIResourceOrThrow` when present on `@/lib/ai-quota`,
 * falling back to `assertWithinAIQuota` in isolated test harnesses that mock
 * `@/lib/ai-quota` with only the legacy export (Vitest Proxy throws on missing exports).
 */
export async function reserveAIQuotaWithLegacyFallback(
  aiQuotaModule: {
    reserveAIResourceOrThrow?: (input: {
      userId: string;
      resourceType: EntitlementResourceType;
      operationId: string;
      requestId?: string;
      jobId?: string;
      ttlMs?: number;
    }) => Promise<QuotaReservation | null>;
    assertWithinAIQuota: (userId: string) => Promise<unknown>;
  },
  input: {
    userId: string;
    resourceType: EntitlementResourceType;
    operationId: string;
    requestId?: string | null;
    ttlMs?: number;
  }
): Promise<QuotaReservation | null> {
  let reserveFn: typeof aiQuotaModule.reserveAIResourceOrThrow;
  try {
    reserveFn =
      typeof aiQuotaModule.reserveAIResourceOrThrow === "function"
        ? aiQuotaModule.reserveAIResourceOrThrow
        : undefined;
  } catch {
    reserveFn = undefined;
  }
  if (reserveFn) {
    return reserveFn({
      userId: input.userId,
      resourceType: input.resourceType,
      operationId: input.operationId,
      requestId: input.requestId ?? undefined,
      ttlMs: input.ttlMs,
    });
  }
  await aiQuotaModule.assertWithinAIQuota(input.userId);
  return null;
}
