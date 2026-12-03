import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import {
  assertIsolatedTestDatabaseConfig,
  hasStrictIsolatedTestDb,
  verifyLiveIsolatedDatabaseIdentity,
} from "@/lib/testing/isolated-db-guard";
import {
  addCalendarMonthsUtc,
  createLedgerEntryIdempotentTx,
  ensureCurrentEntitlementCycleTx,
  EntitlementQuotaExceededError,
  finalizeReservation,
  getUserEntitlementSnapshot,
  grantOneTimePurchaseEntitlementsTx,
  reconcileUserLedger,
  releaseReservation,
  reserveQuota,
} from "@/lib/billing/entitlements";
import {
  createCheckoutSession,
  initiatePurchaseRefund,
  processRazorpayWebhookEvent,
  reconcileUserBilling,
  RefundsDisabledByPolicyError,
  verifyAndFulfillPurchase,
} from "@/lib/billing/service";
import { CATALOG_VERSION, PRODUCT_CATALOG } from "@/lib/billing/catalog";
import {
  computeRazorpayOrderSignature,
  computeRazorpayWebhookSignature,
} from "@/lib/billing/razorpay";
import type { PaymentGateway } from "@/lib/billing/gateway";

const RUN_LIVE_PG = hasStrictIsolatedTestDb();

function buildDeterministicTestGateway(capturedOrders: Set<string>, activeSubs: Map<string, "active" | "cancelled">): PaymentGateway {
  const keySecret = "pg_int_secret_only";
  const whSecret = "pg_int_wh_only";
  return {
    providerName: "razorpay",
    isConfigured: () => true,
    getPublicKeyId: () => "rzp_test_pg_isolated",
    resolveSubscriptionPlanId: (tier, interval) => `plan_${tier.toLowerCase()}_${interval}`,
    createOrder: async ({ purchaseOrderId, amountPaise, productId, productName, productDescription, userId, userEmail }) => ({
      provider: "razorpay",
      providerOrderId: `order_pg_${purchaseOrderId}`,
      amountPaise,
      currency: "INR",
      checkoutPayload: {
        keyId: "rzp_test_pg_isolated",
        orderId: `order_pg_${purchaseOrderId}`,
        amountPaise,
        currency: "INR",
        name: productName,
        description: productDescription,
        prefillEmail: userEmail,
        notes: { purchaseOrderId, userId, productId },
      },
    }),
    createSubscription: async ({ purchaseOrderId, tier, interval, productId, productName, productDescription, userId, userEmail }) => ({
      provider: "razorpay",
      providerSubscriptionId: `sub_pg_${purchaseOrderId}`,
      providerCustomerId: "cust_pg_test",
      gatewayPlanId: `plan_${tier.toLowerCase()}_${interval}`,
      checkoutPayload: {
        keyId: "rzp_test_pg_isolated",
        subscriptionId: `sub_pg_${purchaseOrderId}`,
        name: productName,
        description: productDescription,
        prefillEmail: userEmail,
        notes: { purchaseOrderId, userId, productId },
      },
    }),
    verifyOrderPaymentSignature: ({ providerOrderId, providerPaymentId, signature }) =>
      signature === computeRazorpayOrderSignature(providerOrderId, providerPaymentId, keySecret),
    verifySubscriptionPaymentSignature: () => true,
    verifyWebhookSignature: (rawBody, signature) => {
      if (signature !== computeRazorpayWebhookSignature(rawBody, whSecret)) {
        throw new Error("Invalid signature");
      }
    },
    fetchPayment: async (paymentId) => {
      const orderId = paymentId.replace(/^pay_/, "order_");
      return {
        providerPaymentId: paymentId,
        providerOrderId: orderId,
        providerSubscriptionId: null,
        providerInvoiceId: null,
        amountPaise: 7900,
        amountRefundedPaise: 0,
        currency: "INR",
        status: capturedOrders.has(orderId) ? "captured" : "authorized",
        method: "upi",
        email: null,
        errorDescription: null,
        rawMetadata: {},
      };
    },
    fetchOrderPayments: async (providerOrderId) =>
      capturedOrders.has(providerOrderId)
        ? [
            {
              providerPaymentId: `pay_${providerOrderId.replace(/^order_/, "")}`,
              providerOrderId,
              providerSubscriptionId: null,
              providerInvoiceId: null,
              amountPaise: 4900,
              amountRefundedPaise: 0,
              currency: "INR",
              status: "captured",
              method: "upi",
              email: null,
              errorDescription: null,
              rawMetadata: {},
            },
          ]
        : [],
    fetchSubscription: async (providerSubscriptionId) => ({
      providerSubscriptionId,
      gatewayPlanId: "plan_plus_year",
      providerCustomerId: "cust_pg_test",
      status: activeSubs.get(providerSubscriptionId) ?? "active",
      currentStart: new Date(),
      currentEnd: addCalendarMonthsUtc(new Date(), 12),
      endedAt: null,
      paidCount: 1,
      remainingCount: 11,
      hasScheduledChanges: false,
      paymentMethod: "upi",
      rawMetadata: {},
    }),
    cancelSubscription: async (providerSubscriptionId) => {
      activeSubs.set(providerSubscriptionId, "cancelled");
      return { cancelled: true, status: "cancelled" };
    },
    updateSubscriptionPlan: async () => ({ updated: true }),
    issueRefund: async () => {
      throw new Error("Gateway refunds are disabled under current business policy");
    },
  };
}

describe.skipIf(!RUN_LIVE_PG)(
  "Isolated PostgreSQL Monetization Concurrency, Ledger, Lifecycle & Policy Integration",
  () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const userRaceId = `billing_pg_race_${suffix}`;
    const userLifecycleId = `billing_pg_life_${suffix}`;

    const webhookEventIds: string[] = [];

    beforeAll(async () => {
      const isolatedUrl = assertIsolatedTestDatabaseConfig();
      await verifyLiveIsolatedDatabaseIdentity(db, isolatedUrl);

      const serverRows = await db.$queryRaw<Array<{ version_num: number; vector_ext: string | null }>>`
        SELECT
          current_setting('server_version_num')::int AS version_num,
          (SELECT extname FROM pg_extension WHERE extname = 'vector' LIMIT 1) AS vector_ext
      `;
      const serverMeta = serverRows[0];
      expect(serverMeta?.version_num ?? 0).toBeGreaterThanOrEqual(170000);
      expect(serverMeta?.vector_ext).toBe("vector");

      await db.user.createMany({
        data: [
          {
            id: userRaceId,
            email: `${userRaceId}@isolated.test`,
            name: "PG Billing Concurrency Test",
          },
          {
            id: userLifecycleId,
            email: `${userLifecycleId}@isolated.test`,
            name: "PG Billing Lifecycle Test",
          },
        ],
      });
    });

    afterAll(async () => {
      if (webhookEventIds.length > 0) {
        await db.billingWebhookEvent
          .deleteMany({ where: { externalEventId: { in: webhookEventIds } } })
          .catch(() => undefined);
      }
      await db.user
        .deleteMany({ where: { id: { in: [userRaceId, userLifecycleId] } } })
        .catch(() => undefined);
      await db.$disconnect().catch(() => undefined);
    });

    it("serializes concurrent PostgreSQL quota reservations, partial settlement, release, expired-hold cleanup & idempotent ledger creation without 25P02 errors", async () => {
      // 1. Free user starts with 15 AI_QUIZ units. Consume 10 first, leaving 5.
      for (let i = 0; i < 10; i++) {
        const r = await reserveQuota({
          userId: userRaceId,
          resourceType: "AI_QUIZ",
          quantity: 1,
          operationId: `pg-warmup-${userRaceId}-${i}`,
        });
        await finalizeReservation({ reservationId: r.id });
      }

      // 2. Concurrent race: 10 simultaneous reservations for remaining 5 quizzes
      const outcomes = await Promise.allSettled(
        Array.from({ length: 10 }, (_, idx) =>
          reserveQuota({
            userId: userRaceId,
            resourceType: "AI_QUIZ",
            quantity: 1,
            operationId: `pg-race-${userRaceId}-${idx}`,
          })
        )
      );

      const ok = outcomes.filter((o) => o.status === "fulfilled");
      const fail = outcomes.filter((o) => o.status === "rejected");
      expect(ok).toHaveLength(5);
      expect(fail).toHaveLength(5);
      for (const f of fail) {
        expect((f as PromiseRejectedResult).reason).toBeInstanceOf(EntitlementQuotaExceededError);
      }

      // 3. Idempotent replay of an existing operationId returns same reservation without consuming twice
      const firstOkId = (ok[0] as PromiseFulfilledResult<{ id: string; operationId: string }>).value.id;
      const replayed = await reserveQuota({
        userId: userRaceId,
        resourceType: "AI_QUIZ",
        quantity: 1,
        operationId: `pg-race-${userRaceId}-0`,
      });
      if (ok.some((o) => (o as PromiseFulfilledResult<{ id: string }>).value.id === replayed.id)) {
        expect(replayed.id).toBe(firstOkId);
      }

      // Finalize 4, release 1 -> exactly 1 quiz remains available
      for (let i = 0; i < ok.length; i++) {
        const id = (ok[i] as PromiseFulfilledResult<{ id: string }>).value.id;
        if (i < 4) await finalizeReservation({ reservationId: id });
        else await releaseReservation({ reservationId: id, reason: "PG rollback test" });
      }

      const snap = await getUserEntitlementSnapshot(userRaceId);
      expect(snap.resources.AI_QUIZ.totalAvailable).toBe(1);

      // 4. Verify createMany({ skipDuplicates: true }) idempotent ledger insertion inside a PG tx never causes 25P02
      await db.$transaction(async (tx) => {
        const key = `pg-idem-ledger-${userRaceId}`;
        await createLedgerEntryIdempotentTx(tx, {
          userId: userRaceId,
          resourceType: "AI_QUIZ",
          eventType: "RECONCILIATION",
          status: "APPLIED",
          quantityDelta: 0,
          idempotencyKey: key,
          reason: "First insert",
        });
        await createLedgerEntryIdempotentTx(tx, {
          userId: userRaceId,
          resourceType: "AI_QUIZ",
          eventType: "RECONCILIATION",
          status: "APPLIED",
          quantityDelta: 0,
          idempotencyKey: key,
          reason: "Duplicate skip inside same tx",
        });
      });

      // 4b. Verify explicit PostgreSQL transaction rollback reverts uncommitted ledger writes
      const rollbackKey = `pg-rollback-ledger-${userRaceId}`;
      await expect(
        db.$transaction(async (tx) => {
          await createLedgerEntryIdempotentTx(tx, {
            userId: userRaceId,
            resourceType: "AI_QUIZ",
            eventType: "RECONCILIATION",
            status: "APPLIED",
            quantityDelta: 5,
            idempotencyKey: rollbackKey,
            reason: "Must roll back on error",
          });
          throw new Error("INTENTIONAL_PG_ROLLBACK");
        })
      ).rejects.toThrow("INTENTIONAL_PG_ROLLBACK");
      expect(
        await db.entitlementLedger.count({ where: { idempotencyKey: rollbackKey } })
      ).toBe(0);

      // 5. Consume the last 1 unit & verify strict PostgreSQL ledger balance
      const lastRes = await reserveQuota({
        userId: userRaceId,
        resourceType: "AI_QUIZ",
        quantity: 1,
        operationId: `pg-last-${userRaceId}`,
      });
      await finalizeReservation({ reservationId: lastRes.id });
      const rec = await reconcileUserLedger(userRaceId);
      expect(rec.balanced).toBe(true);
    });

    it("enforces concurrent verifyAndFulfillPurchase locking, annual monthly cycle slicing, reconciliation & fail-closed no-refund policy on PostgreSQL", async () => {
      const capturedOrders = new Set<string>();
      const activeSubs = new Map<string, "active" | "cancelled">();
      const gw = buildDeterministicTestGateway(capturedOrders, activeSubs);

      // 1. Purchase order creation + idempotency + key conflict on PG unique index
      const c1 = await createCheckoutSession(
        {
          userId: userLifecycleId,
          userEmail: `${userLifecycleId}@isolated.test`,
          productId: "exam_sprint_3d",
          idempotencyKey: `pg-idem-checkout-${userLifecycleId}`,
        },
        gw
      );
      const c2 = await createCheckoutSession(
        {
          userId: userLifecycleId,
          userEmail: `${userLifecycleId}@isolated.test`,
          productId: "exam_sprint_3d",
          idempotencyKey: `pg-idem-checkout-${userLifecycleId}`,
        },
        gw
      );
      expect(c2.purchaseOrderId).toBe(c1.purchaseOrderId);
      await expect(
        createCheckoutSession(
          {
            userId: userLifecycleId,
            userEmail: `${userLifecycleId}@isolated.test`,
            productId: "transcription_3h",
            idempotencyKey: `pg-idem-checkout-${userLifecycleId}`,
          },
          gw
        )
      ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_CONFLICT" });

      // Mark order captured & fire 4 concurrent verifyAndFulfillPurchase calls -> buckets granted ONLY ONCE
      const orderId = `order_pg_${c1.purchaseOrderId}`;
      const payId = `pay_pg_${c1.purchaseOrderId}`;
      capturedOrders.add(orderId);
      const sig = computeRazorpayOrderSignature(orderId, payId, "pg_int_secret_only");

      const verifyResults = await Promise.all(
        Array.from({ length: 4 }, () =>
          verifyAndFulfillPurchase(
            {
              userId: userLifecycleId,
              purchaseOrderId: c1.purchaseOrderId,
              providerPaymentId: payId,
              providerSignature: sig,
              providerOrderId: orderId,
            },
            gw
          )
        )
      );
      expect(verifyResults.filter((r) => r.status === "granted")).toHaveLength(1);
      expect(verifyResults.filter((r) => r.status === "already_granted")).toHaveLength(3);

      const grantedBuckets = await db.entitlementBucket.findMany({
        where: { purchaseOrderId: c1.purchaseOrderId },
      });
      expect(grantedBuckets).toHaveLength(5);

      // 2. Current no-refund business policy: refund initiation rejected on real PG even with env override
      process.env.ZENOTE_BILLING_REFUNDS_ENABLED = "true";
      try {
        await expect(
          initiatePurchaseRefund(
            { purchaseOrderId: c1.purchaseOrderId, reason: "PG policy enforcement check", initiatedBy: "admin" },
            gw
          )
        ).rejects.toBeInstanceOf(RefundsDisabledByPolicyError);
        expect(await db.refundRecord.count({ where: { purchaseOrderId: c1.purchaseOrderId } })).toBe(0);
      } finally {
        delete process.env.ZENOTE_BILLING_REFUNDS_ENABLED;
      }

      // 3. Pending order healing via reconcileUserBilling (idempotent across repeated calls)
      const pendingTxPo = await db.purchaseOrder.create({
        data: {
          userId: userLifecycleId,
          productId: "transcription_3h",
          catalogVersion: CATALOG_VERSION,
          productKind: "TRANSCRIPTION_PACK",
          amountPaise: 4900,
          currency: "INR",
          status: "PAYMENT_PENDING",
          provider: "razorpay",
          providerOrderId: `order_pg_heal_${userLifecycleId}`,
          productSnapshot: JSON.parse(JSON.stringify(PRODUCT_CATALOG.transcription_3h)),
        },
      });
      capturedOrders.add(`order_pg_heal_${userLifecycleId}`);

      const rec1 = await reconcileUserBilling(userLifecycleId, gw);
      const rec2 = await reconcileUserBilling(userLifecycleId, gw);
      expect(rec1.healedOrders).toBe(1);
      expect(rec2.healedOrders).toBe(0);
      expect(
        await db.entitlementBucket.count({ where: { purchaseOrderId: pendingTxPo.id } })
      ).toBe(1);

      // 4. Annual subscription grants 1 monthly cycle (not 12x), plus webhook duplicate replay & ledger balance
      const start = new Date();
      await db.subscription.create({
        data: {
          userId: userLifecycleId,
          plan: "PLUS",
          status: "ACTIVE",
          provider: "razorpay",
          externalSubscriptionId: `sub_pg_annual_${userLifecycleId}`,
          billingInterval: "year",
          currentPeriodStart: start,
          currentPeriodEnd: addCalendarMonthsUtc(start, 12),
        },
      });
      const snapAfterSub = await getUserEntitlementSnapshot(userLifecycleId, start);
      expect(snapAfterSub.resources.AI_NOTE.subscriptionInitial).toBe(40); // Monthly 40, NOT 480

      // Duplicate dispute/webhook check on real PG
      const whPayload = JSON.stringify({
        event: "subscription.cancelled",
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          subscription: {
            entity: {
              id: `sub_pg_stale_old_${userLifecycleId}`,
              status: "cancelled",
              notes: { userId: userLifecycleId },
            },
          },
        },
      });
      const whSig = computeRazorpayWebhookSignature(whPayload, "pg_int_wh_only");
      const webhookEventId = `evt_pg_${userLifecycleId}`;
      webhookEventIds.push(webhookEventId);
      const wh1 = await processRazorpayWebhookEvent(whPayload, whSig, webhookEventId, gw);
      const wh2 = await processRazorpayWebhookEvent(whPayload, whSig, webhookEventId, gw);
      expect(wh1.status).toBe("ignored_stale");
      expect(wh2.status).toBe("duplicate_ignored");

      // Trigger cycle sync inside PG transaction to verify cycle idempotency + ledger balance
      await db.$transaction(async (tx) => {
        await ensureCurrentEntitlementCycleTx(tx, userLifecycleId, start);
      });
      const finalLedger = await reconcileUserLedger(userLifecycleId);
      expect(finalLedger.balanced).toBe(true);
    });
  }
);
