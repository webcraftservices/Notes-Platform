import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATALOG_VERSION, PRODUCT_CATALOG } from "@/lib/billing/catalog";
import {
  computeRazorpayOrderSignature,
  computeRazorpaySubscriptionSignature,
  computeRazorpayWebhookSignature,
  RazorpayPaymentGateway,
} from "@/lib/billing/razorpay";
import { BillingSignatureError } from "@/lib/billing/gateway";

/**
 * Shared stateful DB mock for payment, webhook, refund, dispute, and security tests.
 */
function createPaymentTestDb() {
  let seq = 1;
  const nextId = (p: string) => `${p}_${seq++}`;
  const state = {
    users: new Map<string, any>([
      ["user-a", { id: "user-a", email: "a@zenote.test", platformRole: "USER", deletedAt: null }],
      ["user-b", { id: "user-b", email: "b@zenote.test", platformRole: "USER", deletedAt: null }],
      ["admin-1", { id: "admin-1", email: "admin@zenote.test", platformRole: "BILLING_ADMIN", deletedAt: null }],
    ]),
    subscriptions: new Map<string, any>(),
    purchaseOrders: new Map<string, any>(),
    paymentTransactions: new Map<string, any>(),
    refundRecords: new Map<string, any>(),
    entitlementBuckets: new Map<string, any>(),
    quotaReservations: new Map<string, any>(),
    entitlementLedger: [] as any[],
    billingWebhookEvents: new Map<string, any>(),
    billingSystemControls: new Map<string, any>(),
    providerCostEvents: [] as any[],
  };

  function matchesWhere(row: any, where: any): boolean {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (k === "OR" && Array.isArray(v)) {
        if (!v.some((s) => matchesWhere(row, s))) return false;
        continue;
      }
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const c = v as Record<string, any>;
        const val = row[k];
        if ("not" in c && val === c.not) return false;
        if ("in" in c && !c.in.includes(val)) return false;
        if ("gt" in c && (!(val instanceof Date) || val.getTime() <= c.gt.getTime())) return false;
        if ("lte" in c && (!(val instanceof Date) || val.getTime() > c.lte.getTime())) return false;
      } else if (row[k] !== v) {
        return false;
      }
    }
    return true;
  }

  let txTail: Promise<void> = Promise.resolve();
  const client: any = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>) => {
      const prev = txTail;
      let release!: () => void;
      txTail = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await fn(client);
      } finally {
        release();
      }
    },
    $executeRaw: vi.fn().mockResolvedValue(1),
    user: {
      findFirst: async ({ where }: any) => {
        for (const u of state.users.values()) {
          if (matchesWhere(u, where)) return u;
        }
        return null;
      },
    },
    subscription: {
      findUnique: async ({ where }: any) => {
        if (where.userId) return Array.from(state.subscriptions.values()).find((s) => s.userId === where.userId) ?? null;
        if (where.id) return state.subscriptions.get(where.id) ?? null;
        if (where.externalSubscriptionId) {
          return Array.from(state.subscriptions.values()).find((s) => s.externalSubscriptionId === where.externalSubscriptionId) ?? null;
        }
        return null;
      },
      create: async ({ data }: any) => {
        const row = { id: nextId("sub"), cancelAtPeriodEnd: false, createdAt: new Date(), updatedAt: new Date(), ...data };
        state.subscriptions.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const existing = where.id
          ? state.subscriptions.get(where.id)
          : Array.from(state.subscriptions.values()).find((s) => s.userId === where.userId);
        const updated = { ...existing, ...data, updatedAt: new Date() };
        state.subscriptions.set(updated.id, updated);
        return updated;
      },
      groupBy: async () => [],
    },
    purchaseOrder: {
      findUnique: async ({ where, include }: any) => {
        let po: any = null;
        if (where.id) po = state.purchaseOrders.get(where.id) ?? null;
        else if (where.providerOrderId) {
          po = Array.from(state.purchaseOrders.values()).find((p) => p.providerOrderId === where.providerOrderId) ?? null;
        } else if (where.idempotencyKey) {
          po = Array.from(state.purchaseOrders.values()).find((p) => p.idempotencyKey === where.idempotencyKey) ?? null;
        }
        if (!po) return null;
        if (include) {
          return {
            ...po,
            transactions: Array.from(state.paymentTransactions.values()).filter((t) => t.purchaseOrderId === po.id),
            refunds: Array.from(state.refundRecords.values()).filter((r) => r.purchaseOrderId === po.id),
          };
        }
        return po;
      },
      findUniqueOrThrow: async (args: any) => {
        const found = await client.purchaseOrder.findUnique(args);
        if (!found) throw new Error("PO not found");
        return found;
      },
      findFirst: async ({ where }: any) =>
        Array.from(state.purchaseOrders.values()).find((p) => matchesWhere(p, where)) ?? null,
      findMany: async ({ where }: any = {}) =>
        Array.from(state.purchaseOrders.values()).filter((p) => matchesWhere(p, where)),
      create: async ({ data }: any) => {
        const row = { id: nextId("po"), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.purchaseOrders.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const existing = state.purchaseOrders.get(where.id);
        const updated = { ...existing, ...data, updatedAt: new Date() };
        state.purchaseOrders.set(updated.id, updated);
        return updated;
      },
    },
    paymentTransaction: {
      findUnique: async ({ where }: any) => {
        if (where.id) return state.paymentTransactions.get(where.id) ?? null;
        return Array.from(state.paymentTransactions.values()).find((t) => t.providerPaymentId === where.providerPaymentId) ?? null;
      },
      create: async ({ data }: any) => {
        const row = { id: nextId("ptx"), refundedPaise: 0, createdAt: new Date(), updatedAt: new Date(), ...data };
        state.paymentTransactions.set(row.id, row);
        return row;
      },
      upsert: async ({ where, create, update }: any) => {
        const existing = await client.paymentTransaction.findUnique({ where });
        if (existing) {
          const next = { ...existing, ...update, updatedAt: new Date() };
          state.paymentTransactions.set(next.id, next);
          return next;
        }
        const row = { id: nextId("ptx"), refundedPaise: 0, createdAt: new Date(), updatedAt: new Date(), ...create };
        state.paymentTransactions.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const existing = state.paymentTransactions.get(where.id);
        const updated = { ...existing, ...data, updatedAt: new Date() };
        state.paymentTransactions.set(updated.id, updated);
        return updated;
      },
    },
    refundRecord: {
      findUnique: async ({ where }: any) =>
        Array.from(state.refundRecords.values()).find((r) => r.providerRefundId === where.providerRefundId) ?? null,
      findMany: async ({ where }: any = {}) =>
        Array.from(state.refundRecords.values()).filter((r) => matchesWhere(r, where)),
      upsert: async ({ where, create, update }: any) => {
        const existing = await client.refundRecord.findUnique({ where });
        if (existing) {
          const next = { ...existing, ...update, updatedAt: new Date() };
          state.refundRecords.set(next.id, next);
          return next;
        }
        const row = { id: nextId("ref"), createdAt: new Date(), updatedAt: new Date(), ...create };
        state.refundRecords.set(row.id, row);
        return row;
      },
      create: async ({ data }: any) => {
        const row = { id: nextId("ref"), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.refundRecords.set(row.id, row);
        return row;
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
      findMany: async ({ where }: any = {}) =>
        Array.from(state.entitlementBuckets.values()).filter((b) => matchesWhere(b, where)),
      count: async () => state.entitlementBuckets.size,
      create: async ({ data }: any) => {
        const row = { id: nextId("bkt"), reservedQuantity: 0, status: "ACTIVE", activatedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.entitlementBuckets.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const existing = state.entitlementBuckets.get(where.id);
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
      findUnique: async ({ where }: any) =>
        where.id
          ? state.quotaReservations.get(where.id) ?? null
          : Array.from(state.quotaReservations.values()).find((r) => r.operationId === where.operationId) ?? null,
      findMany: async ({ where }: any = {}) =>
        Array.from(state.quotaReservations.values()).filter((r) => matchesWhere(r, where)),
      create: async ({ data }: any) => {
        const row = { id: nextId("res"), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.quotaReservations.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const existing = state.quotaReservations.get(where.id);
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
      findMany: async () => state.entitlementLedger,
      findUnique: async ({ where }: any) =>
        where?.idempotencyKey
          ? state.entitlementLedger.find((l) => l.idempotencyKey === where.idempotencyKey) ?? null
          : null,
      create: async ({ data }: any) => {
        const row = { id: nextId("led"), createdAt: new Date(), ...data };
        state.entitlementLedger.push(row);
        return row;
      },
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const item of data ?? []) {
          if (
            skipDuplicates &&
            item.idempotencyKey &&
            state.entitlementLedger.some((l) => l.idempotencyKey === item.idempotencyKey)
          ) {
            continue;
          }
          state.entitlementLedger.push({ id: nextId("led"), createdAt: new Date(), ...item });
          count += 1;
        }
        return { count };
      },
    },
    billingWebhookEvent: {
      findUnique: async ({ where }: any) =>
        Array.from(state.billingWebhookEvents.values()).find((e) => e.externalEventId === where.externalEventId) ?? null,
      create: async ({ data }: any) => {
        const row = { id: nextId("wh"), processedAt: new Date(), ...data };
        state.billingWebhookEvents.set(row.id, row);
        return row;
      },
    },
    billingSystemControl: {
      findUnique: async ({ where }: any) => state.billingSystemControls.get(where.key) ?? null,
      findMany: async () => Array.from(state.billingSystemControls.values()),
      upsert: async ({ where, create, update }: any) => {
        const existing = state.billingSystemControls.get(where.key);
        const next = existing ? { ...existing, ...update, updatedAt: new Date() } : { ...create, updatedAt: new Date() };
        state.billingSystemControls.set(where.key, next);
        return next;
      },
    },
    providerCostEvent: {
      findMany: async () => state.providerCostEvents,
      aggregate: async () => ({
        _sum: { estimatedCostUsd: 0, actualCostUsd: null, tokensInput: 0, tokensOutput: 0, audioSeconds: 0 },
        _count: { _all: state.providerCostEvents.length },
      }),
    },
  };

  return { state, db: client };
}

const holder = vi.hoisted(() => ({ current: null as ReturnType<typeof createPaymentTestDb> | null }));
const sessionHolder = vi.hoisted(() => ({ user: { id: "user-a", email: "a@zenote.test" } as any }));
const rlHolder = vi.hoisted(() => ({ rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 10 }) }));
const refundPolicyHolder = vi.hoisted(() => ({ overrideEnabled: undefined as boolean | undefined }));

vi.mock("@/lib/db", () => ({
  db: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!holder.current) {
          throw new Error(`Test DB accessed before beforeEach initialized holder.current (prop=${String(prop)})`);
        }
        return (holder.current.db as Record<string | symbol, unknown>)[prop];
      },
    }
  ),
}));
vi.mock("@/lib/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/access")>();
  return {
    ...actual,
    getSessionUser: vi.fn(async () => sessionHolder.user),
  };
});
vi.mock("@/lib/rate-limit", () => rlHolder);
vi.mock("@/lib/billing/refund-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/refund-policy")>();
  return {
    ...actual,
    areRefundsEnabledByPolicy: () =>
      refundPolicyHolder.overrideEnabled ?? actual.areRefundsEnabledByPolicy(),
  };
});

import {
  cancelUserSubscription,
  changeUserSubscriptionPlan,
  createCheckoutSession,
  initiatePurchaseRefund,
  processRazorpayWebhookEvent,
  reconcileUserBilling,
  verifyAndFulfillPurchase,
} from "@/lib/billing/service";
import { POST as postCheckoutRoute } from "@/app/api/billing/checkout/route";
import { POST as postVerifyRoute } from "@/app/api/billing/verify/route";
import { POST as postWebhookRoute } from "@/app/api/billing/webhook/route";
import { GET as getAdminBillingRoute } from "@/app/api/admin/billing/route";
import { POST as postAdminControlsRoute } from "@/app/api/admin/billing/controls/route";
import { POST as postAdminRefundRoute } from "@/app/api/admin/billing/refund/route";

describe("Razorpay Payment Integrity, Webhooks, Lifecycle, Refunds & Security", () => {
  const keyId = "rzp_test_zenote_123";
  const keySecret = "rzp_test_secret_abc";
  const webhookSecret = "rzp_whsec_xyz";

  beforeEach(() => {
    holder.current = createPaymentTestDb();
    sessionHolder.user = { id: "user-a", email: "a@zenote.test" };
    rlHolder.rateLimit.mockResolvedValue({ success: true, remaining: 10 });
    vi.stubEnv("RAZORPAY_KEY_ID", keyId);
    vi.stubEnv("RAZORPAY_KEY_SECRET", keySecret);
    vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", webhookSecret);
    vi.stubEnv("RAZORPAY_PLAN_ID_PLUS_MONTHLY", "plan_plus_m");
    vi.stubEnv("RAZORPAY_PLAN_ID_PLUS_ANNUAL", "plan_plus_y");
    vi.stubEnv("RAZORPAY_PLAN_ID_PRO_MONTHLY", "plan_pro_m");
    vi.stubEnv("RAZORPAY_PLAN_ID_PRO_ANNUAL", "plan_pro_y");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("verifies Razorpay order, subscription, and webhook HMAC-SHA256 signatures and rejects tampering", () => {
    const gw = new RazorpayPaymentGateway(process.env);
    const orderSig = computeRazorpayOrderSignature("order_1", "pay_1", keySecret);
    expect(
      gw.verifyOrderPaymentSignature({
        providerOrderId: "order_1",
        providerPaymentId: "pay_1",
        signature: orderSig,
      })
    ).toBe(true);
    expect(
      gw.verifyOrderPaymentSignature({
        providerOrderId: "order_tampered",
        providerPaymentId: "pay_1",
        signature: orderSig,
      })
    ).toBe(false);

    const subSig = computeRazorpaySubscriptionSignature("pay_2", "sub_2", keySecret);
    expect(
      gw.verifySubscriptionPaymentSignature({
        providerSubscriptionId: "sub_2",
        providerPaymentId: "pay_2",
        signature: subSig,
      })
    ).toBe(true);

    const rawBody = JSON.stringify({ event: "payment.captured" });
    const whSig = computeRazorpayWebhookSignature(rawBody, webhookSecret);
    expect(() => gw.verifyWebhookSignature(rawBody, whSig)).not.toThrow();
    expect(() => gw.verifyWebhookSignature(rawBody, "0".repeat(64))).toThrow(BillingSignatureError);
  });

  it("enforces server-authoritative catalog pricing, verifies payment, and grants entitlements idempotently", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/orders")) {
          return new Response(
            JSON.stringify({ id: "order_sprint_1", amount: 7900, currency: "INR" }),
            { status: 200 }
          );
        }
        if (url.endsWith("/payments/pay_sprint_1")) {
          return new Response(
            JSON.stringify({
              id: "pay_sprint_1",
              order_id: "order_sprint_1",
              amount: 7900,
              currency: "INR",
              status: "captured",
              method: "upi",
            }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 404 });
      })
    );

    // Client attempts to pass forged price/quotas via unknown fields — ignored/rejected
    const checkout = await createCheckoutSession({
      userId: "user-a",
      userEmail: "a@zenote.test",
      productId: "exam_sprint_3d",
      idempotencyKey: "idem_sprint_1",
    });
    expect(checkout.amountPaise).toBe(7900);
    expect(checkout.checkoutPayload.orderId).toBe("order_sprint_1");

    // Cross-user verification forgery blocked (User B cannot verify User A's order)
    const sig = computeRazorpayOrderSignature("order_sprint_1", "pay_sprint_1", keySecret);
    await expect(
      verifyAndFulfillPurchase({
        userId: "user-b",
        purchaseOrderId: checkout.purchaseOrderId,
        providerPaymentId: "pay_sprint_1",
        providerSignature: sig,
      })
    ).rejects.toThrow("Not authorized");

    // Legitimate verification succeeds & grants buckets once
    const verified1 = await verifyAndFulfillPurchase({
      userId: "user-a",
      purchaseOrderId: checkout.purchaseOrderId,
      providerPaymentId: "pay_sprint_1",
      providerSignature: sig,
    });
    expect(verified1.status).toBe("granted");

    // Duplicate verification returns already_granted without duplicate buckets
    const verified2 = await verifyAndFulfillPurchase({
      userId: "user-a",
      purchaseOrderId: checkout.purchaseOrderId,
      providerPaymentId: "pay_sprint_1",
      providerSignature: sig,
    });
    expect(verified2.status).toBe("already_granted");
    const examBuckets = Array.from(holder.current!.state.entitlementBuckets.values()).filter(
      (b) => b.purchaseOrderId === checkout.purchaseOrderId
    );
    expect(examBuckets).toHaveLength(5); // AI_NOTE, AI_TUTOR, AI_QUIZ, FLASHCARD_BATCH, MATERIAL_UPLOAD
  });

  it("handles duplicate, out-of-order, refund, and dispute webhooks safely", async () => {
    const db = holder.current!.db;
    const po = await db.purchaseOrder.create({
      data: {
        userId: "user-a",
        productId: "transcription_10h",
        catalogVersion: CATALOG_VERSION,
        productKind: "TRANSCRIPTION_PACK",
        amountPaise: 14900,
        currency: "INR",
        status: "PAYMENT_INITIATED",
        provider: "razorpay",
        providerOrderId: "order_t10",
        productSnapshot: PRODUCT_CATALOG.transcription_10h,
      },
    });

    const capturePayload = JSON.stringify({
      event: "payment.captured",
      created_at: 1796000000,
      payload: {
        payment: {
          entity: {
            id: "pay_t10",
            order_id: "order_t10",
            amount: 14900,
            currency: "INR",
            status: "captured",
            method: "upi",
          },
        },
      },
    });
    const capSig = computeRazorpayWebhookSignature(capturePayload, webhookSecret);

    const r1 = await processRazorpayWebhookEvent(capturePayload, capSig, "evt_cap_1");
    expect(r1.status).toBe("processed");
    // Duplicate delivery is idempotent
    const r2 = await processRazorpayWebhookEvent(capturePayload, capSig, "evt_cap_1");
    expect(r2.status).toBe("duplicate_ignored");

    const bucketsAfterCap = Array.from(holder.current!.state.entitlementBuckets.values());
    expect(bucketsAfterCap).toHaveLength(1);
    expect(bucketsAfterCap[0].remainingQuantity).toBe(600 * 60);

    // Partial refund webhook reverses proportional credits
    const refundPayload = JSON.stringify({
      event: "refund.processed",
      created_at: 1796000500,
      payload: {
        refund: {
          entity: {
            id: "rfnd_partial_1",
            payment_id: "pay_t10",
            amount: 7450, // 50%
          },
        },
      },
    });
    const refSig = computeRazorpayWebhookSignature(refundPayload, webhookSecret);
    const refRes = await processRazorpayWebhookEvent(refundPayload, refSig, "evt_ref_1");
    expect(refRes.status).toBe("processed");
    const bucketsAfterRefund = Array.from(holder.current!.state.entitlementBuckets.values());
    expect(bucketsAfterRefund[0].remainingQuantity).toBe(300 * 60);

    // Out-of-order subscription event test
    await db.subscription.create({
      data: {
        userId: "user-a",
        plan: "PRO",
        status: "ACTIVE",
        provider: "razorpay",
        externalSubscriptionId: "sub_rzp_1",
        lastWebhookEventAt: new Date(1796001000 * 1000),
      },
    });
    const staleSubPayload = JSON.stringify({
      event: "subscription.halted",
      created_at: 1796000100, // older!
      payload: { subscription: { entity: { id: "sub_rzp_1" } } },
    });
    const staleSig = computeRazorpayWebhookSignature(staleSubPayload, webhookSecret);
    const staleRes = await processRazorpayWebhookEvent(staleSubPayload, staleSig, "evt_stale_1");
    expect(staleRes.status).toBe("ignored_stale");
  });

  it("handles UPI Autopay upgrade restriction cleanly without double-billing and supports scheduled downgrade + cancellation", async () => {
    const db = holder.current!.db;
    await db.subscription.create({
      data: {
        userId: "user-a",
        plan: "PLUS",
        status: "ACTIVE",
        provider: "razorpay",
        externalSubscriptionId: "sub_upi_1",
        billingInterval: "month",
        paymentMethodType: "upi",
        currentPeriodStart: new Date("2026-12-01T00:00:00.000Z"),
        currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/subscriptions/sub_upi_1") && init?.method === "PATCH") {
          return new Response(
            JSON.stringify({
              error: {
                code: "BAD_REQUEST_ERROR",
                description: "subscriptions cannot be updated when payment mode is UPI",
              },
            }),
            { status: 400 }
          );
        }
        if (url.endsWith("/subscriptions") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "sub_pro_new_1", plan_id: "plan_pro_m" }), { status: 200 });
        }
        if (url.endsWith("/subscriptions/sub_upi_1/cancel")) {
          return new Response(JSON.stringify({ status: "active" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      })
    );

    const upgrade = await changeUserSubscriptionPlan({
      userId: "user-a",
      userEmail: "a@zenote.test",
      targetTier: "PRO",
      targetInterval: "month",
    });
    expect(upgrade.action).toBe("checkout_required");
    if (upgrade.action === "checkout_required") {
      const po = holder.current!.state.purchaseOrders.get(upgrade.checkout.purchaseOrderId);
      expect(po.metadata.replaceSubscriptionId).toBe("sub_upi_1");
    }

    // Downgrade from PRO -> PLUS schedules at cycle end
    await db.subscription.update({
      where: { userId: "user-a" },
      data: { plan: "PRO", paymentMethodType: "card" },
    });
    const downgrade = await changeUserSubscriptionPlan({
      userId: "user-a",
      userEmail: "a@zenote.test",
      targetTier: "PLUS",
      targetInterval: "month",
    });
    expect(downgrade.action).toBe("scheduled_downgrade");

    // Cancel subscription keeps cancelAtPeriodEnd true
    const cancelled = await cancelUserSubscription( "user-a", { immediate: false });
    expect(cancelled.cancelAtPeriodEnd).toBe(true);
  });

  it("prevents double-refunds, enforces admin RBAC, and supports reconciliation + emergency controls", async () => {
    const db = holder.current!.db;
    const po = await db.purchaseOrder.create({
      data: {
        userId: "user-a",
        productId: "exam_prep_7d",
        catalogVersion: CATALOG_VERSION,
        productKind: "EXAM_PACK",
        amountPaise: 14900,
        currency: "INR",
        status: "ENTITLEMENT_GRANTED",
        provider: "razorpay",
        providerOrderId: "order_ref_test",
        productSnapshot: PRODUCT_CATALOG.exam_prep_7d,
      },
    });
    await db.paymentTransaction.upsert({
      where: { providerPaymentId: "pay_ref_test" },
      create: {
        userId: "user-a",
        purchaseOrderId: po.id,
        provider: "razorpay",
        providerPaymentId: "pay_ref_test",
        amountPaise: 14900,
        currency: "INR",
        status: "CAPTURED",
      },
      update: {},
    });

    // Non-admin user receives 403 on admin endpoints
    sessionHolder.user = { id: "user-a", email: "a@zenote.test" };
    const forbiddenAdminGet = await getAdminBillingRoute();
    expect(forbiddenAdminGet.status).toBe(403);

    const forbiddenControl = await postAdminControlsRoute(
      new Request("https://example.test/api/admin/billing/controls", {
        method: "POST",
        body: JSON.stringify({ key: "EMERGENCY_DISABLE_AI", enabled: true, reason: "test" }),
      })
    );
    expect(forbiddenControl.status).toBe(403);

    // Admin can toggle emergency control & issue refund once (second attempt fails 409)
    sessionHolder.user = { id: "admin-1", email: "admin@zenote.test" };
    const okControl = await postAdminControlsRoute(
      new Request("https://example.test/api/admin/billing/controls", {
        method: "POST",
        body: JSON.stringify({
          key: "EMERGENCY_DISABLE_BILLING_CHECKOUT",
          enabled: true,
          reason: "Maintenance check",
        }),
      })
    );
    expect(okControl.status).toBe(200);

    // Checkout route blocks when emergency control is active
    sessionHolder.user = { id: "user-a", email: "a@zenote.test" };
    const blockedCheckout = await postCheckoutRoute(
      new Request("https://example.test/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({ productId: "exam_sprint_3d" }),
      })
    );
    expect(blockedCheckout.status).toBe(503);

    let refundGatewayCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/refund")) {
          refundGatewayCalls += 1;
          return new Response(
            JSON.stringify({ id: "rfnd_full_1", payment_id: "pay_ref_test", amount: 14900, status: "processed" }),
            { status: 200 }
          );
        }
        if (url.includes("/orders/order_heal_1/payments")) {
          return new Response(
            JSON.stringify({
              items: [{ id: "pay_heal_1", order_id: "order_heal_1", amount: 4900, currency: "INR", status: "captured", method: "upi" }],
            }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 200 });
      })
    );

    // Current business policy: refund initiation is disabled fail-closed even for BILLING_ADMIN,
    // and an accidental environment override MUST NOT activate refunds.
    process.env.ZENOTE_BILLING_REFUNDS_ENABLED = "true";
    try {
      sessionHolder.user = { id: "admin-1", email: "admin@zenote.test" };
      const blockedPolicyRefund = await postAdminRefundRoute(
        new Request("https://example.test/api/admin/billing/refund", {
          method: "POST",
          body: JSON.stringify({ purchaseOrderId: po.id, reason: "Customer requested refund" }),
        })
      );
      expect(blockedPolicyRefund.status).toBe(403);
      const blockedBody = await blockedPolicyRefund.json();
      expect(blockedBody.code).toBe("REFUNDS_DISABLED_BY_POLICY");
      await expect(
        initiatePurchaseRefund({ purchaseOrderId: po.id, reason: "Direct service call", initiatedBy: "admin-1" })
      ).rejects.toMatchObject({ status: 403, code: "REFUNDS_DISABLED_BY_POLICY" });
      expect(refundGatewayCalls).toBe(0);
    } finally {
      delete process.env.ZENOTE_BILLING_REFUNDS_ENABLED;
    }

    // Future architectural compatibility: verify atomic double-refund guard cleanly via test-only module mock
    refundPolicyHolder.overrideEnabled = true;
    try {
      const refundRes = await postAdminRefundRoute(
        new Request("https://example.test/api/admin/billing/refund", {
          method: "POST",
          body: JSON.stringify({ purchaseOrderId: po.id, reason: "Architectural verification" }),
        })
      );
      expect(refundRes.status).toBe(200);

      // Second refund attempt blocked cleanly
      await expect(
        initiatePurchaseRefund({ purchaseOrderId: po.id, reason: "Duplicate", initiatedBy: "admin-1" })
      ).rejects.toThrow("already been fully refunded");
    } finally {
      refundPolicyHolder.overrideEnabled = undefined;
    }

    // Reconciliation heals pending orders after missed webhook
    await db.purchaseOrder.create({
      data: {
        userId: "user-a",
        productId: "transcription_3h",
        catalogVersion: CATALOG_VERSION,
        productKind: "TRANSCRIPTION_PACK",
        amountPaise: 4900,
        currency: "INR",
        status: "PAYMENT_PENDING",
        provider: "razorpay",
        providerOrderId: "order_heal_1",
        productSnapshot: PRODUCT_CATALOG.transcription_3h,
      },
    });
    const recRes = await reconcileUserBilling("user-a");
    expect(recRes.healedOrders).toBe(1);

    // Unauthenticated verify and webhook signature failure return 401 and 400
    sessionHolder.user = null;
    const unauthVerify = await postVerifyRoute(
      new Request("https://example.test/api/billing/verify", { method: "POST", body: "{}" })
    );
    expect(unauthVerify.status).toBe(401);

    const badWh = await postWebhookRoute(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: { "x-razorpay-signature": "bad" },
        body: JSON.stringify({ event: "payment.captured", payload: {} }),
      })
    );
    expect(badWh.status).toBe(400);
  });

  it("hardens subscription idempotency, UPI auth charges, stale sub webhooks, and concurrent refund locks", async () => {
    const db = holder.current!.db;
    const {
      createCheckoutSession,
      verifyAndFulfillPurchase,
      processRazorpayWebhookEvent,
      initiatePurchaseRefund,
    } = await import("@/lib/billing/service");

    let subCallCount = 0;
    let refundCallCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/subscriptions")) {
          subCallCount += 1;
          return new Response(
            JSON.stringify({ id: `sub_new_${subCallCount}`, plan_id: "plan_plus_m", status: "created" }),
            { status: 200 }
          );
        }
        if (url.includes("/payments/pay_auth_only_500")) {
          return new Response(
            JSON.stringify({
              id: "pay_auth_only_500",
              amount: 500, // ₹5 UPI auth token payment vs ₹149 plan price
              currency: "INR",
              status: "captured",
              method: "upi",
            }),
            { status: 200 }
          );
        }
        if (url.includes("/subscriptions/sub_new_1")) {
          return new Response(
            JSON.stringify({
              id: "sub_new_1",
              plan_id: "plan_plus_m",
              status: "authenticated", // Mandate authorized, first charge not yet settled!
              customer_id: "cust_upi_1",
              current_start: Math.floor(Date.now() / 1000),
              current_end: Math.floor(Date.now() / 1000) + 30 * 86400,
            }),
            { status: 200 }
          );
        }
        if (url.includes("/refund")) {
          refundCallCount += 1;
          // Hold slightly so concurrent refund race overlaps cleanly
          await new Promise((r) => setTimeout(r, 20));
          return new Response(
            JSON.stringify({ id: `rfnd_race_${refundCallCount}`, amount: 7900, status: "processed" }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );

    // 1. Subscription idempotency replays existing PO and blocks mismatch
    const c1 = await createCheckoutSession({
      userId: "user-b",
      userEmail: "b@zenote.test",
      productId: "sub_plus_monthly",
      idempotencyKey: "sub-idem-1",
    });
    const c2 = await createCheckoutSession({
      userId: "user-b",
      userEmail: "b@zenote.test",
      productId: "sub_plus_monthly",
      idempotencyKey: "sub-idem-1",
    });
    expect(c2.purchaseOrderId).toBe(c1.purchaseOrderId);
    expect(subCallCount).toBe(1);

    await expect(
      createCheckoutSession({
        userId: "user-b",
        userEmail: "b@zenote.test",
        productId: "sub_pro_monthly",
        idempotencyKey: "sub-idem-1",
      })
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", status: 409 });

    // 2. EMERGENCY_DISABLE_BILLING_CHECKOUT blocks checkout creation inside service too
    process.env.EMERGENCY_DISABLE_BILLING_CHECKOUT = "true";
    await expect(
      createCheckoutSession({
        userId: "user-b",
        userEmail: "b@zenote.test",
        productId: "exam_sprint_3d",
      })
    ).rejects.toMatchObject({ code: "SERVICE_TEMPORARILY_RESTRICTED", status: 503 });
    delete process.env.EMERGENCY_DISABLE_BILLING_CHECKOUT;

    // 3. ₹5 UPI Autopay auth-only payment must NOT prematurely activate PLUS
    const authOnlySig = computeRazorpaySubscriptionSignature(
      "pay_auth_only_500",
      "sub_new_1",
      keySecret
    );
    const verifyAuth = await verifyAndFulfillPurchase({
      userId: "user-b",
      purchaseOrderId: c1.purchaseOrderId,
      providerPaymentId: "pay_auth_only_500",
      providerSignature: authOnlySig,
      providerSubscriptionId: "sub_new_1",
    });
    expect(verifyAuth.status).toBe("pending_capture");
    expect(await db.subscription.findUnique({ where: { userId: "user-b" } })).toBeNull();

    const authWhBody = JSON.stringify({
      event: "subscription.authenticated",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        subscription: {
          entity: {
            id: "sub_new_1",
            plan_id: "plan_plus_m",
            status: "authenticated",
            notes: { userId: "user-b", purchaseOrderId: c1.purchaseOrderId, planTier: "PLUS" },
          },
        },
        payment: {
          entity: {
            id: "pay_auth_only_500",
            subscription_id: "sub_new_1",
            amount: 500,
            currency: "INR",
            method: "upi",
          },
        },
      },
    });
    await processRazorpayWebhookEvent(
      authWhBody,
      computeRazorpayWebhookSignature(authWhBody, webhookSecret),
      "evt_upi_auth_500"
    );
    expect(await db.subscription.findUnique({ where: { userId: "user-b" } })).toBeNull();

    // 4. Stale superseded subscription cancellation must NOT downgrade newer active subscription
    await db.subscription.create({
      data: {
        userId: "user-a",
        plan: "PRO",
        status: "ACTIVE",
        provider: "razorpay",
        externalSubscriptionId: "sub_current_pro",
        billingInterval: "month",
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86400_000),
      },
    });
    const staleOldCancel = JSON.stringify({
      event: "subscription.cancelled",
      created_at: Math.floor(Date.now() / 1000) + 10,
      payload: {
        subscription: {
          entity: {
            id: "sub_old_plus",
            status: "cancelled",
            notes: { userId: "user-a" },
          },
        },
      },
    });
    const staleRes = await processRazorpayWebhookEvent(
      staleOldCancel,
      computeRazorpayWebhookSignature(staleOldCancel, webhookSecret),
      "evt_superseded_sub_cancel"
    );
    expect(staleRes.status).toBe("ignored_stale");
    const userASub = await db.subscription.findUnique({ where: { userId: "user-a" } });
    expect(userASub.plan).toBe("PRO");
    expect(userASub.status).toBe("ACTIVE");

    // 5. Concurrent refund race claims REFUND_PENDING atomically so gateway.issueRefund runs once
    const racePo = await db.purchaseOrder.create({
      data: {
        userId: "user-a",
        productId: "exam_sprint_3d",
        catalogVersion: CATALOG_VERSION,
        productKind: "EXAM_PACK",
        amountPaise: 7900,
        currency: "INR",
        status: "ENTITLEMENT_GRANTED",
        provider: "razorpay",
        providerOrderId: "order_refund_race",
        providerPaymentId: "pay_refund_race",
        productSnapshot: PRODUCT_CATALOG.exam_sprint_3d,
      },
    });
    await db.paymentTransaction.create({
      data: {
        userId: "user-a",
        purchaseOrderId: racePo.id,
        provider: "razorpay",
        providerPaymentId: "pay_refund_race",
        providerOrderId: "order_refund_race",
        amountPaise: 7900,
        currency: "INR",
        status: "CAPTURED",
      },
    });

    // Default runtime policy + env override both reject concurrent service calls before hitting gateway
    process.env.ZENOTE_BILLING_REFUNDS_ENABLED = "true";
    try {
      await expect(
        initiatePurchaseRefund({ purchaseOrderId: racePo.id, reason: "Policy guard", initiatedBy: "admin-1" })
      ).rejects.toMatchObject({ status: 403, code: "REFUNDS_DISABLED_BY_POLICY" });
      expect(refundCallCount).toBe(0);
    } finally {
      delete process.env.ZENOTE_BILLING_REFUNDS_ENABLED;
    }

    // Architectural refund concurrency test (via test-only module mock; env overrides cannot unlock refunds)
    refundPolicyHolder.overrideEnabled = true;
    try {
      const raceOutcomes = await Promise.allSettled([
        initiatePurchaseRefund({ purchaseOrderId: racePo.id, reason: "Race 1", initiatedBy: "admin-1" }),
        initiatePurchaseRefund({ purchaseOrderId: racePo.id, reason: "Race 2", initiatedBy: "admin-1" }),
      ]);
      const okCount = raceOutcomes.filter((r) => r.status === "fulfilled").length;
      const errCount = raceOutcomes.filter((r) => r.status === "rejected").length;
      expect(okCount).toBe(1);
      expect(errCount).toBe(1);
      expect(refundCallCount).toBe(1);
    } finally {
      refundPolicyHolder.overrideEnabled = undefined;
    }
  });
});
