import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BILLING_CURRENCY,
  CATALOG_VERSION,
  DAY_MS,
  GB,
  HOUR_MS,
  MB,
  PRODUCT_CATALOG,
  SUBSCRIPTION_PLAN_SPECS,
  getProductById,
  resolveProductSnapshot,
} from "@/lib/billing/catalog";
import { getPlanLimits, resolveEffectivePlanTier } from "@/lib/plans";

/**
 * Stateful in-memory transactional Prisma double faithfully enforcing
 * unique constraints, per-user mutex serialization (simulating
 * pg_advisory_xact_lock), and atomic rollbacks on error.
 */
function createStatefulBillingDb() {
  let idSeq = 1;
  const nextId = (prefix: string) => `${prefix}_${idSeq++}`;

  const state = {
    subscriptions: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    paymentTransactions: new Map<string, any>(),
    refundRecords: new Map<string, any>(),
    entitlementBuckets: new Map<string, any>(),
    quotaReservations: new Map<string, any>(),
    entitlementLedger: [] as any[],
    providerCostEvents: [] as any[],
    billingWebhookEvents: new Map<string, any>(),
    billingSystemControls: new Map<string, any>(),
  };

  let lockChain = Promise.resolve();
  const withSerializedTx = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    const prev = lockChain;
    let release!: () => void;
    lockChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    const snapshot = structuredClone(state);
    try {
      const tx = makeClient(true);
      const res = await fn(tx);
      return res;
    } catch (err) {
      // Rollback state on error
      state.subscriptions = snapshot.subscriptions;
      state.purchaseOrders = snapshot.purchaseOrders;
      state.paymentTransactions = snapshot.paymentTransactions;
      state.refundRecords = snapshot.refundRecords;
      state.entitlementBuckets = snapshot.entitlementBuckets;
      state.quotaReservations = snapshot.quotaReservations;
      state.entitlementLedger = snapshot.entitlementLedger;
      state.providerCostEvents = snapshot.providerCostEvents;
      state.billingWebhookEvents = snapshot.billingWebhookEvents;
      state.billingSystemControls = snapshot.billingSystemControls;
      throw err;
    } finally {
      release();
    }
  };

  function matchesWhere(row: any, where: any): boolean {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (k === "OR" && Array.isArray(v)) {
        if (!v.some((sub) => matchesWhere(row, sub))) return false;
        continue;
      }
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const cond = v as Record<string, any>;
        const val = row[k];
        if ("not" in cond && val === cond.not) return false;
        if ("in" in cond && !cond.in.includes(val)) return false;
        if ("gt" in cond && (!(val instanceof Date) || val.getTime() <= cond.gt.getTime())) return false;
        if ("gte" in cond && (!(val instanceof Date) || val.getTime() < cond.gte.getTime())) return false;
        if ("lte" in cond && (!(val instanceof Date) || val.getTime() > cond.lte.getTime())) return false;
      } else if (row[k] !== v) {
        return false;
      }
    }
    return true;
  }

  function makeClient(inTx = false): any {
    return {
      $transaction: async <T>(fn: (tx: any) => Promise<T>) => (inTx ? fn(makeClient(true)) : withSerializedTx(fn)),
      $executeRaw: vi.fn().mockResolvedValue(1),
      subscription: {
        findUnique: async ({ where }: any) => {
          if (where.userId) {
            return Array.from(state.subscriptions.values()).find((s) => s.userId === where.userId) ?? null;
          }
          if (where.id) return state.subscriptions.get(where.id) ?? null;
          if (where.externalSubscriptionId) {
            return Array.from(state.subscriptions.values()).find((s) => s.externalSubscriptionId === where.externalSubscriptionId) ?? null;
          }
          return null;
        },
        create: async ({ data }: any) => {
          const now = new Date();
          const row = {
            id: nextId("sub"),
            status: "ACTIVE",
            provider: "razorpay",
            cancelAtPeriodEnd: false,
            pendingPlan: null,
            pendingBillingInterval: null,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            entitlementCycleStart: null,
            entitlementCycleEnd: null,
            graceUntil: null,
            createdAt: now,
            updatedAt: now,
            ...data,
          };
          state.subscriptions.set(row.id, row);
          return row;
        },
        update: async ({ where, data }: any) => {
          const existing = where.id
            ? state.subscriptions.get(where.id)
            : Array.from(state.subscriptions.values()).find((s) => s.userId === where.userId);
          if (!existing) throw new Error("Subscription not found");
          const updated = { ...existing, ...data, updatedAt: new Date() };
          state.subscriptions.set(updated.id, updated);
          return updated;
        },
      },
      purchaseOrder: {
        findUnique: async ({ where }: any) => {
          if (where.id) return state.purchaseOrders.get(where.id) ?? null;
          if (where.providerOrderId) {
            return Array.from(state.purchaseOrders.values()).find((p) => p.providerOrderId === where.providerOrderId) ?? null;
          }
          if (where.idempotencyKey) {
            return Array.from(state.purchaseOrders.values()).find((p) => p.idempotencyKey === where.idempotencyKey) ?? null;
          }
          return null;
        },
        findUniqueOrThrow: async (args: any) => {
          const found = await makeClient(true).purchaseOrder.findUnique(args);
          if (!found) throw new Error("PO not found");
          return found;
        },
        create: async ({ data }: any) => {
          const now = new Date();
          const row = {
            id: data.id ?? nextId("po"),
            createdAt: now,
            updatedAt: now,
            grantedAt: null,
            verifiedAt: null,
            ...data,
          };
          state.purchaseOrders.set(row.id, row);
          return row;
        },
        update: async ({ where, data }: any) => {
          const existing = state.purchaseOrders.get(where.id);
          if (!existing) throw new Error("PO not found");
          const updated = { ...existing, ...data, updatedAt: new Date() };
          state.purchaseOrders.set(updated.id, updated);
          return updated;
        },
      },
      entitlementBucket: {
        findUnique: async ({ where }: any) => {
          if (where.id) return state.entitlementBuckets.get(where.id) ?? null;
          if (where.grantKey) {
            return Array.from(state.entitlementBuckets.values()).find((b) => b.grantKey === where.grantKey) ?? null;
          }
          return null;
        },
        findMany: async ({ where }: any = {}) => {
          return Array.from(state.entitlementBuckets.values()).filter((b) => matchesWhere(b, where));
        },
        create: async ({ data }: any) => {
          if (data.grantKey) {
            const dup = Array.from(state.entitlementBuckets.values()).find((b) => b.grantKey === data.grantKey);
            if (dup) throw new Error("Unique grantKey violation");
          }
          const now = new Date();
          const row = {
            id: nextId("bkt"),
            reservedQuantity: 0,
            status: "ACTIVE",
            activatedAt: data.activatedAt ?? now,
            expiresAt: data.expiresAt ?? null,
            purchaseOrderId: null,
            subscriptionId: null,
            cycleKey: null,
            createdAt: now,
            updatedAt: now,
            ...data,
          };
          state.entitlementBuckets.set(row.id, row);
          return row;
        },
        update: async ({ where, data }: any) => {
          const existing = state.entitlementBuckets.get(where.id);
          if (!existing) throw new Error("Bucket not found");
          const updated = { ...existing, ...data, updatedAt: new Date() };
          state.entitlementBuckets.set(updated.id, updated);
          return updated;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, b] of state.entitlementBuckets.entries()) {
            if (matchesWhere(b, where)) {
              state.entitlementBuckets.set(id, { ...b, ...data, updatedAt: new Date() });
              count += 1;
            }
          }
          return { count };
        },
      },
      quotaReservation: {
        findUnique: async ({ where }: any) => {
          if (where.id) return state.quotaReservations.get(where.id) ?? null;
          if (where.operationId) {
            return Array.from(state.quotaReservations.values()).find((r) => r.operationId === where.operationId) ?? null;
          }
          return null;
        },
        findMany: async ({ where }: any = {}) => {
          return Array.from(state.quotaReservations.values()).filter((r) => matchesWhere(r, where));
        },
        create: async ({ data }: any) => {
          const dup = Array.from(state.quotaReservations.values()).find((r) => r.operationId === data.operationId);
          if (dup) throw new Error("Unique operationId violation");
          const now = new Date();
          const row = { id: nextId("res"), createdAt: now, updatedAt: now, ...data };
          state.quotaReservations.set(row.id, row);
          return row;
        },
        update: async ({ where, data }: any) => {
          const existing = state.quotaReservations.get(where.id);
          if (!existing) throw new Error("Reservation not found");
          const updated = { ...existing, ...data, updatedAt: new Date() };
          state.quotaReservations.set(updated.id, updated);
          return updated;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, r] of state.quotaReservations.entries()) {
            if (matchesWhere(r, where)) {
              state.quotaReservations.set(id, { ...r, ...data, updatedAt: new Date() });
              count += 1;
            }
          }
          return { count };
        },
      },
      entitlementLedger: {
        findMany: async ({ where }: any = {}) =>
          state.entitlementLedger.filter((l) => matchesWhere(l, where)),
        create: async ({ data }: any) => {
          if (data.idempotencyKey && state.entitlementLedger.some((l) => l.idempotencyKey === data.idempotencyKey)) {
            throw new Error("Unique ledger idempotencyKey violation");
          }
          const row = { id: nextId("led"), createdAt: new Date(), ...data };
          state.entitlementLedger.push(row);
          return row;
        },
      },
      providerCostEvent: {
        create: async ({ data }: any) => {
          const row = { id: nextId("cost"), createdAt: new Date(), ...data };
          state.providerCostEvents.push(row);
          return row;
        },
      },
    };
  }

  return { state, db: makeClient(false) };
}

const stateful = vi.hoisted(() => ({ current: null as ReturnType<typeof createStatefulBillingDb> | null }));
vi.mock("@/lib/db", () => ({
  get db() {
    return stateful.current!.db;
  },
}));

import {
  computeEntitlementCycleWindow,
  EntitlementQuotaExceededError,
  finalizeReservation,
  getUserEntitlementSnapshot,
  grantOneTimePurchaseEntitlementsTx,
  reconcileUserLedger,
  releaseReservation,
  reserveQuota,
} from "@/lib/billing/entitlements";

describe("Monetization Product Catalog, Entitlements, Priorities & Concurrency", () => {
  beforeEach(() => {
    stateful.current = createStatefulBillingDb();
  });

  describe("14.1 Authoritative Product Catalog", () => {
    it("matches every finalized subscription price, quota, storage, file size, and group allowance", () => {
      expect(BILLING_CURRENCY).toBe("INR");
      expect(CATALOG_VERSION).toBe("2026-12-01.v1");

      // FREE
      const free = SUBSCRIPTION_PLAN_SPECS.FREE;
      expect(free.monthlyPriceInr).toBe(0);
      expect(free.maxActiveSubjects).toBe(5);
      expect(free.maxTopicsTotal).toBe(50);
      expect(free.maxSavedNotes).toBe(100);
      expect(free.materialsPerMonth).toBe(20);
      expect(free.maxFileSizeBytes).toBe(25 * MB);
      expect(free.aiNoteGenerationsPerMonth).toBe(10);
      expect(free.aiTutorMessagesPerMonth).toBe(30);
      expect(free.aiQuizzesPerMonth).toBe(15);
      expect(free.flashcardBatchesPerMonth).toBe(10);
      expect(free.flashcardReviewsUnlimited).toBe(true);
      expect(free.transcriptionMinutesPerMonth).toBe(180);
      expect(free.storageBytes).toBe(500 * MB);
      expect(free.maxGroupsJoined).toBe(2);

      // PLUS
      const plus = SUBSCRIPTION_PLAN_SPECS.PLUS;
      expect(plus.monthlyPriceInr).toBe(149);
      expect(plus.annualPriceInr).toBe(1199);
      expect(plus.maxActiveSubjects).toBeNull();
      expect(plus.materialsPerMonth).toBe(100);
      expect(plus.maxFileSizeBytes).toBe(100 * MB);
      expect(plus.aiNoteGenerationsPerMonth).toBe(40);
      expect(plus.aiTutorMessagesPerMonth).toBe(300);
      expect(plus.aiQuizzesPerMonth).toBe(30);
      expect(plus.flashcardBatchesPerMonth).toBe(30);
      expect(plus.transcriptionMinutesPerMonth).toBe(600);
      expect(plus.storageBytes).toBe(5 * GB);
      expect(plus.maxGroupsJoined).toBe(5);

      // PRO
      const pro = SUBSCRIPTION_PLAN_SPECS.PRO;
      expect(pro.monthlyPriceInr).toBe(299);
      expect(pro.annualPriceInr).toBe(2499);
      expect(pro.maxActiveSubjects).toBeNull();
      expect(pro.materialsPerMonth).toBe(300);
      expect(pro.maxFileSizeBytes).toBe(200 * MB);
      expect(pro.aiNoteGenerationsPerMonth).toBe(100);
      expect(pro.aiTutorMessagesPerMonth).toBe(1000);
      expect(pro.aiQuizzesPerMonth).toBe(100);
      expect(pro.flashcardBatchesPerMonth).toBe(100);
      expect(pro.transcriptionMinutesPerMonth).toBe(900);
      expect(pro.storageBytes).toBe(20 * GB);
      expect(pro.maxGroupsJoined).toBe(10);
    });

    it("matches every finalized exam pack and transcription pack specification", () => {
      const sprint = PRODUCT_CATALOG.exam_sprint_3d;
      expect(sprint.priceInr).toBe(79);
      expect(sprint.durationMs).toBe(72 * HOUR_MS);
      expect(sprint.grants).toEqual({
        AI_NOTE: 10,
        AI_TUTOR: 30,
        AI_QUIZ: 10,
        FLASHCARD_BATCH: 10,
        MATERIAL_UPLOAD: 10,
      });
      expect(sprint.includesTranscription).toBe(false);
      expect(sprint.unlocksSubscriptionFeatures).toBe(false);

      const prep = PRODUCT_CATALOG.exam_prep_7d;
      expect(prep.priceInr).toBe(149);
      expect(prep.durationMs).toBe(7 * DAY_MS);
      expect(prep.grants).toEqual({
        AI_NOTE: 25,
        AI_TUTOR: 100,
        AI_QUIZ: 20,
        FLASHCARD_BATCH: 20,
        MATERIAL_UPLOAD: 30,
      });

      const rev = PRODUCT_CATALOG.exam_revision_14d;
      expect(rev.priceInr).toBe(249);
      expect(rev.durationMs).toBe(14 * DAY_MS);
      expect(rev.grants).toEqual({
        AI_NOTE: 50,
        AI_TUTOR: 200,
        AI_QUIZ: 30,
        FLASHCARD_BATCH: 30,
        MATERIAL_UPLOAD: 50,
      });

      expect(PRODUCT_CATALOG.transcription_3h.priceInr).toBe(49);
      expect(PRODUCT_CATALOG.transcription_3h.grants.TRANSCRIPTION_SECONDS).toBe(180 * 60);
      expect(PRODUCT_CATALOG.transcription_10h.priceInr).toBe(149);
      expect(PRODUCT_CATALOG.transcription_10h.grants.TRANSCRIPTION_SECONDS).toBe(600 * 60);
      expect(PRODUCT_CATALOG.transcription_25h.priceInr).toBe(499);
      expect(PRODUCT_CATALOG.transcription_25h.grants.TRANSCRIPTION_SECONDS).toBe(1500 * 60);

      expect(getProductById("fake_product")).toBeNull();
      expect(resolveProductSnapshot("exam_sprint_3d", CATALOG_VERSION)?.amountPaise).toBe(7900);
    });
  });

  describe("14.2 Annual Monthly Entitlement Cycles & Subscription Lifecycle", () => {
    it("gives annual subscribers monthly cycles rather than 12 months simultaneously", () => {
      const start = new Date("2026-01-15T00:00:00.000Z");
      const end = new Date("2027-01-15T00:00:00.000Z");
      const sub = {
        id: "sub_ann",
        plan: "PLUS",
        status: "ACTIVE",
        billingInterval: "year",
        currentPeriodStart: start,
        currentPeriodEnd: end,
      };

      const m0 = computeEntitlementCycleWindow(sub, new Date("2026-01-20T00:00:00.000Z"));
      const m1 = computeEntitlementCycleWindow(sub, new Date("2026-02-20T00:00:00.000Z"));
      const m11 = computeEntitlementCycleWindow(sub, new Date("2026-12-20T00:00:00.000Z"));

      expect(m0.canonicalPlan).toBe("PLUS");
      expect(m0.window.cycleIndex).toBe(0);
      expect(m1.window.cycleIndex).toBe(1);
      expect(m11.window.cycleIndex).toBe(11);
      expect(m0.window.cycleKey).not.toBe(m1.window.cycleKey);
    });

    it("handles cancelAtPeriodEnd, expiration back to Free, and grace period deterministically", () => {
      const now = new Date("2026-06-10T00:00:00.000Z");
      expect(
        resolveEffectivePlanTier(
          {
            plan: "PRO",
            status: "CANCELLED",
            cancelAtPeriodEnd: true,
            currentPeriodEnd: new Date("2026-06-20T00:00:00.000Z"),
          },
          now
        )
      ).toBe("PRO");

      expect(
        resolveEffectivePlanTier(
          {
            plan: "PRO",
            status: "CANCELLED",
            cancelAtPeriodEnd: true,
            currentPeriodEnd: new Date("2026-06-05T00:00:00.000Z"),
          },
          now
        )
      ).toBe("FREE");

      expect(
        resolveEffectivePlanTier(
          {
            plan: "PLUS",
            status: "PAST_DUE",
            graceUntil: new Date("2026-06-12T00:00:00.000Z"),
          },
          now
        )
      ).toBe("PLUS");

      expect(
        resolveEffectivePlanTier(
          {
            plan: "PLUS",
            status: "PAST_DUE",
            graceUntil: new Date("2026-06-09T00:00:00.000Z"),
          },
          now
        )
      ).toBe("FREE");
    });
  });

  describe("14.3 & 14.4 Mandatory Consumption Priority, Stacking, Expiry & Preservation", () => {
    it("Example A & B: consumes soonest-expiring Exam Pack first, preserves Subscription, and expires only the Sprint", async () => {
      vi.useFakeTimers();
      try {
        const db = stateful.current!.db;
        const userId = "user-exam";
        const t0 = new Date("2026-12-01T10:00:00.000Z");
        vi.setSystemTime(t0);

        // Seed Plus subscription
        await db.subscription.create({
          data: {
            userId,
            plan: "PLUS",
            status: "ACTIVE",
            billingInterval: "month",
            currentPeriodStart: t0,
            currentPeriodEnd: new Date("2027-01-01T10:00:00.000Z"),
          },
        });

        const poPrep = await db.purchaseOrder.create({
          data: {
            userId,
            productId: "exam_prep_7d",
            catalogVersion: CATALOG_VERSION,
            productKind: "EXAM_PACK",
            amountPaise: 14900,
            status: "PAYMENT_VERIFIED",
            productSnapshot: PRODUCT_CATALOG.exam_prep_7d,
          },
        });
        const poSprint = await db.purchaseOrder.create({
          data: {
            userId,
            productId: "exam_sprint_3d",
            catalogVersion: CATALOG_VERSION,
            productKind: "EXAM_PACK",
            amountPaise: 7900,
            status: "PAYMENT_VERIFIED",
            productSnapshot: PRODUCT_CATALOG.exam_sprint_3d,
          },
        });

        await db.$transaction(async (tx: any) => {
          await grantOneTimePurchaseEntitlementsTx(tx, {
            userId,
            purchaseOrderId: poPrep.id,
            productId: "exam_prep_7d",
            activatedAt: t0,
          });
          await grantOneTimePurchaseEntitlementsTx(tx, {
            userId,
            purchaseOrderId: poSprint.id,
            productId: "exam_sprint_3d",
            activatedAt: t0,
          });
        });

        // Plus (30) + Prep (20) + Sprint (10) = 60 quizzes in 3 independent buckets!
        const snapBefore = await getUserEntitlementSnapshot(userId, t0);
        expect(snapBefore.resources.AI_QUIZ.totalAvailable).toBe(60);
        expect(snapBefore.resources.AI_QUIZ.buckets).toHaveLength(3);
        // Transcription must NOT be increased by exam packs (Plus 600 min only)
        expect(snapBefore.resources.TRANSCRIPTION_SECONDS.totalAvailable).toBe(600 * 60);
        // Plus limits stay Plus (not upgraded to Pro!)
        expect(getPlanLimits(snapBefore.canonicalPlan).storageBytes).toBe(5 * GB);

        // Consume 12 quizzes -> must drain all 10 from Sprint (expires soonest) + 2 from Prep, leaving Plus untouched (30)!
        for (let i = 0; i < 12; i++) {
          const res = await reserveQuota({
            userId,
            resourceType: "AI_QUIZ",
            quantity: 1,
            operationId: `quiz-op-${i}`,
          });
          await finalizeReservation({ reservationId: res.id });
        }

        const snapAfter = await getUserEntitlementSnapshot(userId, t0);
        expect(snapAfter.resources.AI_QUIZ.subscriptionRemaining).toBe(30);
        expect(snapAfter.resources.AI_QUIZ.purchasedRemaining).toBe(18); // 20 - 2

        // Advance past Sprint 3-day expiry (Day 4 after grant: 2026-12-05) to verify:
        // 1. Sprint expires cleanly and is no longer available
        // 2. Prep is preserved with 18 remaining units (7-day duration has 3 days left)
        // 3. Plus subscription is preserved with 30 remaining units
        const tSprintExpired = new Date("2026-12-05T10:00:00.000Z");
        vi.setSystemTime(tSprintExpired);
        const snapSprintExpired = await getUserEntitlementSnapshot(userId, tSprintExpired);
        expect(snapSprintExpired.resources.AI_QUIZ.subscriptionRemaining).toBe(30);
        expect(snapSprintExpired.resources.AI_QUIZ.purchasedRemaining).toBe(18); // 18 from Prep preserved!
        expect(snapSprintExpired.resources.AI_QUIZ.totalAvailable).toBe(48); // 30 + 18

        // Advance past Prep 7-day expiry (Day 9 after grant: 2026-12-10) to verify:
        // 1. Both exam packs are now expired
        // 2. Plus subscription remains completely intact with 30 units
        const tAllExpired = new Date("2026-12-10T10:00:00.000Z");
        vi.setSystemTime(tAllExpired);
        const snapAllExpired = await getUserEntitlementSnapshot(userId, tAllExpired);
        expect(snapAllExpired.resources.AI_QUIZ.subscriptionRemaining).toBe(30);
        expect(snapAllExpired.resources.AI_QUIZ.purchasedRemaining).toBe(0);
        expect(snapAllExpired.resources.AI_QUIZ.totalAvailable).toBe(30);

        // Ledger balances perfectly
        const rec = await reconcileUserLedger(userId);
        expect(rec.balanced).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("Example C & D: consumes Transcription Packs FIFO before Subscription, and preserves them on Subscription expiration", async () => {
      vi.useFakeTimers();
      try {
        const db = stateful.current!.db;
        const userId = "user-transcribe";
        const t0 = new Date("2026-12-01T00:00:00.000Z");
        vi.setSystemTime(t0);

      await db.subscription.create({
        data: {
          userId,
          plan: "PLUS",
          status: "ACTIVE",
          billingInterval: "month",
          currentPeriodStart: t0,
          currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
        },
      });

      const poPack1 = await db.purchaseOrder.create({
        data: {
          userId,
          productId: "transcription_10h",
          catalogVersion: CATALOG_VERSION,
          productKind: "TRANSCRIPTION_PACK",
          amountPaise: 14900,
          status: "PAYMENT_VERIFIED",
          productSnapshot: PRODUCT_CATALOG.transcription_10h,
        },
      });
      const poPack2 = await db.purchaseOrder.create({
        data: {
          userId,
          productId: "transcription_3h",
          catalogVersion: CATALOG_VERSION,
          productKind: "TRANSCRIPTION_PACK",
          amountPaise: 4900,
          status: "PAYMENT_VERIFIED",
          productSnapshot: PRODUCT_CATALOG.transcription_3h,
        },
      });

      await db.$transaction(async (tx: any) => {
        await grantOneTimePurchaseEntitlementsTx(tx, {
          userId,
          purchaseOrderId: poPack1.id,
          productId: "transcription_10h",
          activatedAt: new Date("2026-12-01T01:00:00.000Z"),
        });
        await grantOneTimePurchaseEntitlementsTx(tx, {
          userId,
          purchaseOrderId: poPack2.id,
          productId: "transcription_3h",
          activatedAt: new Date("2026-12-01T02:00:00.000Z"),
        });
      });

      // Confirm transcription packs do NOT grant AI credits
      const snap0 = await getUserEntitlementSnapshot(userId, new Date("2026-12-01T03:00:00.000Z"));
      expect(snap0.resources.AI_NOTE.purchasedRemaining).toBe(0);
      expect(snap0.resources.TRANSCRIPTION_SECONDS.purchasedRemaining).toBe(780 * 60); // 10h + 3h
      expect(snap0.resources.TRANSCRIPTION_SECONDS.subscriptionRemaining).toBe(600 * 60); // Plus 10h

      // Transcribe 8 hours -> takes 8h from Pack 1 (FIFO), leaving 2h in Pack 1, 3h in Pack 2, 10h in Plus
      const r1 = await reserveQuota({
        userId,
        resourceType: "TRANSCRIPTION_SECONDS",
        quantity: 8 * 3600,
        operationId: "stt-1",
      });
      await finalizeReservation({ reservationId: r1.id });

      // Transcribe 6 hours -> splits across Pack 1 (2h) + Pack 2 (3h) + Plus (1h)!
      const r2 = await reserveQuota({
        userId,
        resourceType: "TRANSCRIPTION_SECONDS",
        quantity: 6 * 3600,
        operationId: "stt-2",
      });
      await finalizeReservation({ reservationId: r2.id });

      const snap1 = await getUserEntitlementSnapshot(userId, new Date("2026-12-01T04:00:00.000Z"));
      expect(snap1.resources.TRANSCRIPTION_SECONDS.purchasedRemaining).toBe(0);
      expect(snap1.resources.TRANSCRIPTION_SECONDS.subscriptionRemaining).toBe(9 * 3600);

      // Now grant another 3h pack, then expire Plus subscription back to Free
      const poPack3 = await db.purchaseOrder.create({
        data: {
          userId,
          productId: "transcription_3h",
          catalogVersion: CATALOG_VERSION,
          productKind: "TRANSCRIPTION_PACK",
          amountPaise: 4900,
          status: "PAYMENT_VERIFIED",
          productSnapshot: PRODUCT_CATALOG.transcription_3h,
        },
      });
      await db.$transaction(async (tx: any) => {
        await grantOneTimePurchaseEntitlementsTx(tx, {
          userId,
          purchaseOrderId: poPack3.id,
          productId: "transcription_3h",
          activatedAt: new Date("2026-12-01T05:00:00.000Z"),
        });
      });

        const tExpiry = new Date("2027-02-01T00:00:00.000Z");
        vi.setSystemTime(tExpiry);
        const afterExpirySnap = await getUserEntitlementSnapshot(userId, tExpiry);
        expect(afterExpirySnap.canonicalPlan).toBe("FREE");
        expect(afterExpirySnap.resources.TRANSCRIPTION_SECONDS.purchasedRemaining).toBe(3 * 3600); // Preserved!
        expect(afterExpirySnap.resources.TRANSCRIPTION_SECONDS.subscriptionRemaining).toBe(180 * 60); // Free 3h!
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("14.7 & 14.9 Concurrency, Reservations, Releases & Ledger Reconciliation", () => {
    it("prevents race over-consumption when 15 concurrent requests hit a 10-quiz balance", async () => {
      const userId = "user-race";
      // Free user has 15 quizzes -> consume 5 first, leaving 10
      for (let i = 0; i < 5; i++) {
        const res = await reserveQuota({
          userId,
          resourceType: "AI_QUIZ",
          quantity: 1,
          operationId: `warmup-${i}`,
        });
        await finalizeReservation({ reservationId: res.id });
      }

      // Fire 15 concurrent quiz reservations simultaneously
      const results = await Promise.allSettled(
        Array.from({ length: 15 }, (_, idx) =>
          reserveQuota({
            userId,
            resourceType: "AI_QUIZ",
            quantity: 1,
            operationId: `concurrent-quiz-${idx}`,
          })
        )
      );

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(10);
      expect(rejected).toHaveLength(5);
      for (const rej of rejected) {
        expect((rej as PromiseRejectedResult).reason).toBeInstanceOf(EntitlementQuotaExceededError);
      }

      const snap = await getUserEntitlementSnapshot(userId);
      expect(snap.resources.AI_QUIZ.totalAvailable).toBe(0);
      expect(snap.resources.AI_QUIZ.reservedTotal).toBe(10);
    });

    it("releases failed reservations without consuming user quota, while recording provider cost if incurred", async () => {
      const userId = "user-release";
      const res = await reserveQuota({
        userId,
        resourceType: "AI_NOTE",
        quantity: 1,
        operationId: "note-fail-op",
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
      });

      const released = await releaseReservation({
        reservationId: res.id,
        reason: "Upstream timeout",
        providerCostIncurred: true,
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        tokensInput: 1200,
        tokensOutput: 300,
        estimatedCostUsd: 0.00024,
      });
      expect(released?.status).toBe("RELEASED");

      // Calling finalize or release again is idempotent and does not consume
      await finalizeReservation({ reservationId: res.id });
      const snap = await getUserEntitlementSnapshot(userId);
      expect(snap.resources.AI_NOTE.totalAvailable).toBe(10); // Full 10 preserved!
      expect(stateful.current!.state.providerCostEvents).toHaveLength(1);

      const rec = await reconcileUserLedger(userId);
      expect(rec.balanced).toBe(true);
    });

    it("grants fresh epoch-anchored monthly cycle when user cancels and resubscribes on the same UTC day", async () => {
      vi.useFakeTimers();
      try {
        const userId = "user-same-day-resub";
        const t1 = new Date("2026-06-10T04:00:00.000Z");
        vi.setSystemTime(t1);
        await stateful.current!.db.subscription.create({
          data: {
            userId,
            plan: "PLUS",
            status: "ACTIVE",
            billingInterval: "month",
            currentPeriodStart: t1,
            currentPeriodEnd: new Date("2026-07-10T04:00:00.000Z"),
          },
        });
        await getUserEntitlementSnapshot(userId, t1);
        // Consume 3 AI notes on initial morning cycle
        for (let i = 0; i < 3; i++) {
          const res = await reserveQuota({
            userId,
            resourceType: "AI_NOTE",
            quantity: 1,
            operationId: `morning-note-${i}`,
          });
          await finalizeReservation({ reservationId: res.id });
        }
        expect((await getUserEntitlementSnapshot(userId, t1)).resources.AI_NOTE.totalAvailable).toBe(37);

        // Same UTC afternoon: user cancels & starts a new paid period (new epoch currentPeriodStart)
        const t2 = new Date("2026-06-10T16:00:00.000Z");
        vi.setSystemTime(t2);
        await stateful.current!.db.subscription.update({
          where: { userId },
          data: {
            plan: "PLUS",
            status: "ACTIVE",
            currentPeriodStart: t2,
            currentPeriodEnd: new Date("2026-07-10T16:00:00.000Z"),
          },
        });

        const snapAfternoon = await getUserEntitlementSnapshot(userId, t2);
        expect(snapAfternoon.resources.AI_NOTE.totalAvailable).toBe(40);
        const rec = await reconcileUserLedger(userId);
        expect(rec.balanced).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps entitlement ledger strictly zero-drift when an expired bucket still holds open reservations", async () => {
      vi.useFakeTimers();
      try {
        const userId = "user-exp-open-hold";
        const now = new Date("2026-06-10T10:00:00.000Z");
        vi.setSystemTime(now);
        const soonExpiry = new Date("2026-06-10T10:05:00.000Z");
        // Drain FREE 10 AI_NOTE units BEFORE granting Sprint so heldRes reserves directly from exam_sprint_3d
        for (let i = 0; i < 10; i++) {
          const freeRes = await reserveQuota({
            userId,
            resourceType: "AI_NOTE",
            quantity: 1,
            operationId: `drain-free-${i}`,
          });
          await finalizeReservation({ reservationId: freeRes.id });
        }

        const po = await stateful.current!.db.purchaseOrder.create({
          data: {
            userId,
            productId: "exam_sprint_3d",
            catalogVersion: CATALOG_VERSION,
            productKind: "EXAM_PACK",
            amountPaise: 7900,
            status: "PAYMENT_VERIFIED",
            productSnapshot: PRODUCT_CATALOG.exam_sprint_3d,
          },
        });
        await grantOneTimePurchaseEntitlementsTx(stateful.current!.db as any, {
          userId,
          purchaseOrderId: po.id,
          productId: "exam_sprint_3d",
          activatedAt: now,
        });
        // Shorten exam pack bucket expiry so it expires while a hold is active
        for (const b of stateful.current!.state.entitlementBuckets.values()) {
          if (b.userId === userId && b.purchaseOrderId === po.id) {
            b.expiresAt = soonExpiry;
          }
        }
        const heldRes = await reserveQuota({
          userId,
          resourceType: "AI_NOTE",
          quantity: 3,
          operationId: "exam-hold-during-expiry",
        });

        // Advance clock past pack expiresAt and trigger expiration pass
        const afterExpiry = new Date("2026-06-10T10:06:00.000Z");
        vi.setSystemTime(afterExpiry);
        await getUserEntitlementSnapshot(userId, afterExpiry);

        // Finalize only 1 unit of the 3 reserved from the already-expired bucket -> remaining 2 must expire cleanly
        await finalizeReservation({
          reservationId: heldRes.id,
          actualQuantity: 1,
        });

        const snap = await getUserEntitlementSnapshot(userId, afterExpiry);
        expect(snap.resources.AI_NOTE.totalAvailable).toBe(0);
        expect(snap.resources.AI_NOTE.reservedTotal).toBe(0);

        const rec = await reconcileUserLedger(userId);
        expect(rec.balanced).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
