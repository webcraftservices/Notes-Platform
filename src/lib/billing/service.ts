/**
 * Authoritative Internal Billing Lifecycle, Verification, Webhook & Reconciliation Service.
 *
 * Operates on trusted internal billing records (`PurchaseOrder`, `PaymentTransaction`,
 * `RefundRecord`, `Subscription`, `EntitlementBucket`, `EntitlementLedger`) and
 * delegates gateway calls through the `PaymentGateway` abstraction (default: Razorpay).
 */

import crypto from "crypto";
import type {
  PlanTier,
  Prisma,
  PurchaseOrder,
  PurchaseOrderStatus,
  SubscriptionStatus,
} from "@prisma/client";
import { db } from "@/lib/db";
import {
  BILLING_CURRENCY,
  CATALOG_VERSION,
  PLAN_RANK,
  PRODUCT_CATALOG,
  getProductById,
  getSubscriptionProductId,
  isPaidSubscriptionProduct,
  listExamPackProducts,
  listSubscriptionProducts,
  listTranscriptionPackProducts,
  normalizeToCanonicalPlanTier,
  type BillingInterval,
  type BillingProductId,
  type CanonicalPlanTier,
  type CatalogProductDefinition,
} from "@/lib/billing/catalog";
import {
  addCalendarMonthsUtc,
  createLedgerEntryIdempotentTx,
  ensureCurrentEntitlementCycleTx,
  getUserEntitlementSnapshot,
  grantOneTimePurchaseEntitlementsTx,
  type UserEntitlementSnapshot,
} from "@/lib/billing/entitlements";
import { assertCostProtectionClear } from "@/lib/billing/cost-protection";
import {
  BillingGatewayNotConfiguredError,
  BillingSignatureError,
  type PaymentGateway,
} from "@/lib/billing/gateway";
import { RazorpayPaymentGateway } from "@/lib/billing/razorpay";
import {
  BILLING_REFUNDS_ENABLED_BY_POLICY,
  areRefundsEnabledByPolicy,
} from "@/lib/billing/refund-policy";
import { getPlanLimits, PLAN_LIMITS, type PlanLimits } from "@/lib/plans";
import { getStorageUsage } from "@/lib/storage-usage";

const RENEWAL_GRACE_MS = 72 * 60 * 60 * 1000; // 72-hour disclosed recovery grace window on PAST_DUE renewal

export function getDefaultPaymentGateway(env: NodeJS.ProcessEnv = process.env): PaymentGateway {
  return new RazorpayPaymentGateway(env);
}

export class BillingBusinessRuleError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
    public readonly code: string = "BILLING_RULE_ERROR"
  ) {
    super(message);
    this.name = "BillingBusinessRuleError";
  }
}

export class PurchaseNotFoundError extends Error {
  readonly status = 404;
  readonly code = "PURCHASE_NOT_FOUND";
  constructor(message = "Purchase order not found.") {
    super(message);
    this.name = "PurchaseNotFoundError";
  }
}

export class RefundsDisabledByPolicyError extends BillingBusinessRuleError {
  constructor(
    message = "Refund initiation is currently unavailable under Zenote's billing policy."
  ) {
    super(message, 403, "REFUNDS_DISABLED_BY_POLICY");
    this.name = "RefundsDisabledByPolicyError";
  }
}

/**
 * Re-export authoritative source-locked no-refund policy symbol and gate.
 * Defined in `refund-policy.ts` with zero mutable runtime policy objects.
 */
export { BILLING_REFUNDS_ENABLED_BY_POLICY, areRefundsEnabledByPolicy };

const VALID_PO_TRANSITIONS: Record<PurchaseOrderStatus, ReadonlySet<PurchaseOrderStatus>> = {
  CREATED: new Set([
    "PAYMENT_INITIATED",
    "PAYMENT_PENDING",
    "PAYMENT_VERIFIED",
    "PAYMENT_FAILED",
    "CANCELLED",
  ]),
  PAYMENT_INITIATED: new Set([
    "PAYMENT_PENDING",
    "PAYMENT_VERIFIED",
    "PAYMENT_FAILED",
    "CANCELLED",
    "RECONCILIATION_REQUIRED",
  ]),
  PAYMENT_PENDING: new Set([
    "PAYMENT_VERIFIED",
    "PAYMENT_FAILED",
    "CANCELLED",
    "RECONCILIATION_REQUIRED",
  ]),
  PAYMENT_VERIFIED: new Set([
    "ENTITLEMENT_GRANT_PENDING",
    "ENTITLEMENT_GRANTED",
    "RECONCILIATION_REQUIRED",
  ]),
  ENTITLEMENT_GRANT_PENDING: new Set([
    "ENTITLEMENT_GRANTED",
    "RECONCILIATION_REQUIRED",
  ]),
  ENTITLEMENT_GRANTED: new Set([
    "REFUND_PENDING",
    "REFUND_COMPLETED",
    "PARTIALLY_REFUNDED",
    "DISPUTED",
    "CHARGEBACK",
  ]),
  PAYMENT_FAILED: new Set(["RECONCILIATION_REQUIRED"]),
  CANCELLED: new Set([]),
  REFUND_PENDING: new Set([
    "REFUND_COMPLETED",
    "PARTIALLY_REFUNDED",
    "ENTITLEMENT_GRANTED",
    "RECONCILIATION_REQUIRED",
  ]),
  REFUND_COMPLETED: new Set(["DISPUTED", "CHARGEBACK"]),
  PARTIALLY_REFUNDED: new Set([
    "REFUND_PENDING",
    "REFUND_COMPLETED",
    "DISPUTED",
    "CHARGEBACK",
  ]),
  DISPUTED: new Set(["CHARGEBACK", "ENTITLEMENT_GRANTED", "REFUND_COMPLETED"]),
  CHARGEBACK: new Set(["ENTITLEMENT_GRANTED"]),
  RECONCILIATION_REQUIRED: new Set([
    "PAYMENT_VERIFIED",
    "ENTITLEMENT_GRANTED",
    "PAYMENT_FAILED",
    "REFUND_COMPLETED",
    "CANCELLED",
  ]),
};

export function assertPurchaseOrderTransition(
  from: PurchaseOrderStatus,
  to: PurchaseOrderStatus
): void {
  if (from === to) return;
  const allowed = VALID_PO_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new BillingBusinessRuleError(
      `Invalid purchase state transition from ${from} to ${to}.`,
      409,
      "INVALID_BILLING_STATE_TRANSITION"
    );
  }
}

export interface CreateCheckoutResult {
  purchaseOrderId: string;
  productId: BillingProductId;
  kind: CatalogProductDefinition["kind"];
  amountPaise: number;
  currency: "INR";
  provider: string;
  checkoutMode: "order" | "subscription";
  checkoutPayload: Record<string, unknown>;
}

/**
 * Initiates a server-authoritative checkout for any approved paid product
 * (Plus/Pro Monthly/Annual subscription, Exam Pack, or Transcription Pack).
 * Prices, currency, durations, and entitlements are resolved strictly server-side.
 */
export async function createCheckoutSession(
  input: {
    userId: string;
    userEmail: string;
    productId: string;
    idempotencyKey?: string;
    replaceSubscriptionId?: string | null;
  },
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<CreateCheckoutResult> {
  const product = getProductById(input.productId);
  if (!product || product.amountPaise <= 0) {
    throw new BillingBusinessRuleError(
      `Product "${input.productId}" is not a valid purchasable product.`,
      400,
      "INVALID_PRODUCT_ID"
    );
  }

  if (!gateway.isConfigured()) {
    throw new BillingGatewayNotConfiguredError();
  }

  await assertCostProtectionClear({
    userId: input.userId,
    controlKey: "EMERGENCY_DISABLE_BILLING_CHECKOUT",
    operation: "billing_checkout",
  });

  // Idempotent return if same client checkout request is retried (supports both orders & subscriptions)
  if (input.idempotencyKey) {
    const existing = await db.purchaseOrder.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) {
      if (existing.userId !== input.userId || existing.productId !== product.id) {
        throw new BillingBusinessRuleError(
          "Idempotency key conflicts with an existing checkout session.",
          409,
          "IDEMPOTENCY_KEY_CONFLICT"
        );
      }
      const hasGatewayRef =
        existing.productKind === "SUBSCRIPTION"
          ? Boolean(existing.providerSubscriptionId)
          : Boolean(existing.providerOrderId);
      if (
        hasGatewayRef &&
        (existing.status === "PAYMENT_INITIATED" || existing.status === "PAYMENT_PENDING")
      ) {
        const notes: Record<string, string> = {
          userId: input.userId,
          productId: product.id,
          purchaseOrderId: existing.id,
          ...(product.kind === "SUBSCRIPTION" && product.planTier && product.billingInterval
            ? { planTier: product.planTier, billingInterval: product.billingInterval }
            : {}),
        };
        return {
          purchaseOrderId: existing.id,
          productId: existing.productId as BillingProductId,
          kind: existing.productKind,
          amountPaise: existing.amountPaise,
          currency: "INR",
          provider: existing.provider,
          checkoutMode: existing.productKind === "SUBSCRIPTION" ? "subscription" : "order",
          checkoutPayload: {
            keyId: gateway.getPublicKeyId() ?? "",
            ...(existing.productKind === "SUBSCRIPTION"
              ? { subscriptionId: existing.providerSubscriptionId }
              : { orderId: existing.providerOrderId }),
            amountPaise: existing.amountPaise,
            currency: existing.currency,
            name: product.name,
            description: product.description,
            prefillEmail: input.userEmail || undefined,
            notes,
          },
        };
      }
    }
  }

  // Guard against creating duplicate active subscriptions for the exact same tier+interval
  let existingSub = await db.subscription.findUnique({ where: { userId: input.userId } });
  if (product.kind === "SUBSCRIPTION" && product.planTier) {
    const currentEffectiveTier = normalizeToCanonicalPlanTier(existingSub?.plan);
    const activePeriod =
      existingSub &&
      existingSub.status === "ACTIVE" &&
      currentEffectiveTier === product.planTier &&
      existingSub.billingInterval === product.billingInterval &&
      (!existingSub.currentPeriodEnd || existingSub.currentPeriodEnd.getTime() > Date.now()) &&
      !existingSub.cancelAtPeriodEnd;
    if (activePeriod) {
      throw new BillingBusinessRuleError(
        `You already have an active ${product.name} subscription.`,
        409,
        "SUBSCRIPTION_ALREADY_ACTIVE"
      );
    }
  }

  const po = await db.purchaseOrder.create({
    data: {
      userId: input.userId,
      subscriptionId: existingSub?.id ?? null,
      productId: product.id,
      catalogVersion: product.catalogVersion,
      productKind: product.kind,
      billingInterval: product.billingInterval ?? null,
      amountPaise: product.amountPaise,
      currency: BILLING_CURRENCY,
      status: "CREATED",
      provider: gateway.providerName,
      idempotencyKey: input.idempotencyKey ?? null,
      productSnapshot: JSON.parse(JSON.stringify(product)),
      metadata: input.replaceSubscriptionId
        ? { replaceSubscriptionId: input.replaceSubscriptionId }
        : undefined,
    },
  });

  try {
    if (product.kind === "SUBSCRIPTION" && product.planTier && product.billingInterval) {
      const tier = product.planTier as Exclude<CanonicalPlanTier, "FREE">;
      const subRes = await gateway.createSubscription({
        purchaseOrderId: po.id,
        userId: input.userId,
        userEmail: input.userEmail,
        tier,
        interval: product.billingInterval,
        productId: product.id,
        productName: product.name,
        productDescription: product.description,
      });

      await db.purchaseOrder.update({
        where: { id: po.id },
        data: {
          status: "PAYMENT_INITIATED",
          providerSubscriptionId: subRes.providerSubscriptionId,
        },
      });

      return {
        purchaseOrderId: po.id,
        productId: product.id,
        kind: product.kind,
        amountPaise: product.amountPaise,
        currency: BILLING_CURRENCY,
        provider: gateway.providerName,
        checkoutMode: "subscription",
        checkoutPayload: subRes.checkoutPayload,
      };
    }

    const orderRes = await gateway.createOrder({
      purchaseOrderId: po.id,
      userId: input.userId,
      userEmail: input.userEmail,
      productId: product.id,
      productName: product.name,
      productDescription: product.description,
      amountPaise: product.amountPaise,
      currency: BILLING_CURRENCY,
    });

    await db.purchaseOrder.update({
      where: { id: po.id },
      data: {
        status: "PAYMENT_INITIATED",
        providerOrderId: orderRes.providerOrderId,
      },
    });

    return {
      purchaseOrderId: po.id,
      productId: product.id,
      kind: product.kind,
      amountPaise: orderRes.amountPaise,
      currency: BILLING_CURRENCY,
      provider: gateway.providerName,
      checkoutMode: "order",
      checkoutPayload: orderRes.checkoutPayload,
    };
  } catch (err) {
    await db.purchaseOrder
      .update({
        where: { id: po.id },
        data: { status: "PAYMENT_FAILED" },
      })
      .catch(() => undefined);
    throw err;
  }
}

/**
 * Activates or renews a user's Subscription inside `tx`, setting billing periods,
 * clearing grace/pending flags, and provisioning the current monthly entitlement cycle.
 */
async function activateSubscriptionCycleTx(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    planTier: Exclude<CanonicalPlanTier, "FREE">;
    billingInterval: BillingInterval;
    provider: string;
    providerSubscriptionId: string | null;
    providerCustomerId?: string | null;
    gatewayPlanId?: string | null;
    paymentMethodType?: string | null;
    providerPaymentId?: string | null;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    eventTimestamp?: Date;
    purchaseOrderId?: string | null;
    supersedePreviousSubscriptionId?: string | null;
  }
): Promise<string> {
  const now = input.eventTimestamp ?? new Date();
  const periodStart = input.periodStart ?? now;
  const periodEnd =
    input.periodEnd ??
    addCalendarMonthsUtc(periodStart, input.billingInterval === "year" ? 12 : 1);
  const firstCycleEnd = addCalendarMonthsUtc(periodStart, 1);
  const clampedCycleEnd =
    firstCycleEnd.getTime() > periodEnd.getTime() ? periodEnd : firstCycleEnd;

  const existing = await tx.subscription.findUnique({ where: { userId: input.userId } });

  const sub = existing
    ? await tx.subscription.update({
        where: { id: existing.id },
        data: {
          plan: input.planTier as PlanTier,
          status: "ACTIVE",
          provider: input.provider,
          ...(input.providerCustomerId ? { externalCustomerId: input.providerCustomerId } : {}),
          ...(input.providerSubscriptionId
            ? { externalSubscriptionId: input.providerSubscriptionId }
            : {}),
          ...(input.gatewayPlanId ? { externalPriceId: input.gatewayPlanId } : {}),
          billingInterval: input.billingInterval,
          pendingPlan: null,
          pendingBillingInterval: null,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          graceUntil: null,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          entitlementCycleStart: periodStart,
          entitlementCycleEnd: clampedCycleEnd,
          ...(input.paymentMethodType ? { paymentMethodType: input.paymentMethodType } : {}),
          ...(input.providerPaymentId ? { lastPaymentId: input.providerPaymentId } : {}),
          lastWebhookEventAt: now,
        },
      })
    : await tx.subscription.create({
        data: {
          userId: input.userId,
          plan: input.planTier as PlanTier,
          status: "ACTIVE",
          provider: input.provider,
          externalCustomerId: input.providerCustomerId ?? null,
          externalSubscriptionId: input.providerSubscriptionId ?? null,
          externalPriceId: input.gatewayPlanId ?? null,
          billingInterval: input.billingInterval,
          cancelAtPeriodEnd: false,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          entitlementCycleStart: periodStart,
          entitlementCycleEnd: clampedCycleEnd,
          paymentMethodType: input.paymentMethodType ?? null,
          lastPaymentId: input.providerPaymentId ?? null,
          lastWebhookEventAt: now,
        },
      });

  if (input.purchaseOrderId) {
    const existingPo = await tx.purchaseOrder.findUnique({
      where: { id: input.purchaseOrderId },
      select: { status: true, grantedAt: true },
    });
    await tx.purchaseOrder.update({
      where: { id: input.purchaseOrderId },
      data: {
        subscriptionId: sub.id,
        status: "ENTITLEMENT_GRANTED",
        grantedAt: existingPo?.grantedAt ?? now,
      },
    });
  }

  await ensureCurrentEntitlementCycleTx(tx, input.userId, now);
  return sub.id;
}

/**
 * Server-authoritative payment verification after Razorpay Checkout callback.
 *
 * Security invariants:
 * - Verifies PurchaseOrder ownership (`po.userId === userId`).
 * - Verifies HMAC-SHA256 signature using server-stored `providerOrderId` /
 *   `providerSubscriptionId` (never client-supplied amounts/products).
 * - Fetches live payment details from Razorpay API to confirm capture/activation.
 * - Grants entitlements idempotently inside a PostgreSQL advisory-locked transaction.
 */
export async function verifyAndFulfillPurchase(
  input: {
    userId: string;
    purchaseOrderId: string;
    providerPaymentId: string;
    providerSignature: string;
    providerOrderId?: string;
    providerSubscriptionId?: string;
  },
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<{
  status: "granted" | "already_granted" | "pending_capture";
  purchaseOrder: PurchaseOrder;
}> {
  if (!gateway.isConfigured()) {
    throw new BillingGatewayNotConfiguredError();
  }

  const po = await db.purchaseOrder.findUnique({ where: { id: input.purchaseOrderId } });
  if (!po) {
    throw new PurchaseNotFoundError();
  }
  if (po.userId !== input.userId) {
    throw new BillingBusinessRuleError("Not authorized to verify this purchase.", 403, "FORBIDDEN");
  }

  if (po.status === "ENTITLEMENT_GRANTED") {
    return { status: "already_granted", purchaseOrder: po };
  }

  // Guard against re-verifying or granting a cancelled, refunded, or disputed order
  assertPurchaseOrderTransition(po.status, "PAYMENT_VERIFIED");

  // Verify HMAC-SHA256 against the server-stored gateway reference ID
  if (po.productKind === "SUBSCRIPTION") {
    if (!po.providerSubscriptionId) {
      throw new BillingBusinessRuleError("PurchaseOrder is missing providerSubscriptionId.", 400);
    }
    if (
      input.providerSubscriptionId &&
      input.providerSubscriptionId !== po.providerSubscriptionId
    ) {
      throw new BillingSignatureError("Subscription ID mismatch.");
    }
    const valid = gateway.verifySubscriptionPaymentSignature({
      providerSubscriptionId: po.providerSubscriptionId,
      providerPaymentId: input.providerPaymentId,
      signature: input.providerSignature,
    });
    if (!valid) {
      throw new BillingSignatureError("Invalid subscription payment signature.");
    }
  } else {
    if (!po.providerOrderId) {
      throw new BillingBusinessRuleError("PurchaseOrder is missing providerOrderId.", 400);
    }
    if (input.providerOrderId && input.providerOrderId !== po.providerOrderId) {
      throw new BillingSignatureError("Order ID mismatch.");
    }
    const valid = gateway.verifyOrderPaymentSignature({
      providerOrderId: po.providerOrderId,
      providerPaymentId: input.providerPaymentId,
      signature: input.providerSignature,
    });
    if (!valid) {
      throw new BillingSignatureError("Invalid order payment signature.");
    }
  }

  // Authoritative server-to-server verification against Razorpay
  const payment = await gateway.fetchPayment(input.providerPaymentId);
  if (
    po.productKind !== "SUBSCRIPTION" &&
    payment.providerOrderId &&
    payment.providerOrderId !== po.providerOrderId
  ) {
    throw new BillingSignatureError("Payment does not belong to this PurchaseOrder's order_id.");
  }
  if (
    po.productKind === "SUBSCRIPTION" &&
    payment.providerSubscriptionId &&
    payment.providerSubscriptionId !== po.providerSubscriptionId
  ) {
    throw new BillingSignatureError(
      "Payment does not belong to this PurchaseOrder's subscription_id."
    );
  }
  if (payment.currency.toUpperCase() !== po.currency.toUpperCase()) {
    throw new BillingBusinessRuleError("Payment currency mismatch.", 400, "PAYMENT_CURRENCY_MISMATCH");
  }

  const subDetails =
    po.productKind === "SUBSCRIPTION" && po.providerSubscriptionId
      ? await gateway.fetchSubscription(po.providerSubscriptionId).catch(() => null)
      : null;

  if (po.productKind !== "SUBSCRIPTION" && payment.amountPaise !== po.amountPaise) {
    throw new BillingBusinessRuleError(
      "Verified payment amount does not match product catalog price.",
      400,
      "PAYMENT_AMOUNT_MISMATCH"
    );
  }
  if (
    po.productKind === "SUBSCRIPTION" &&
    payment.status === "captured" &&
    payment.amountPaise !== po.amountPaise &&
    // Allow UPI Autopay / mandate Rs.1-Rs.5 refundable token authentication when sub is only authenticated (not yet charged/active)
    !(subDetails?.status === "authenticated" && payment.amountPaise <= 500)
  ) {
    throw new BillingBusinessRuleError(
      "Verified subscription payment amount does not match catalog price.",
      400,
      "PAYMENT_AMOUNT_MISMATCH"
    );
  }

  const isMandateAuthChargeOnly =
    po.productKind === "SUBSCRIPTION" &&
    payment.amountPaise < po.amountPaise &&
    subDetails?.status === "authenticated";

  const isPaymentSettled =
    po.productKind === "SUBSCRIPTION"
      ? !isMandateAuthChargeOnly &&
        ((payment.status === "captured" &&
          (subDetails === null ||
            subDetails.status === "active" ||
            subDetails.status === "authenticated")) ||
          (payment.status === "authorized" && subDetails?.status === "active"))
      : payment.status === "captured";

  if (!isPaymentSettled) {
    const updated = await db.$transaction(async (tx) => {
      await tx.paymentTransaction.upsert({
        where: { providerPaymentId: payment.providerPaymentId },
        create: {
          userId: po.userId,
          purchaseOrderId: po.id,
          subscriptionId: po.subscriptionId,
          provider: gateway.providerName,
          providerPaymentId: payment.providerPaymentId,
          providerOrderId: payment.providerOrderId,
          amountPaise: payment.amountPaise,
          currency: payment.currency,
          method: payment.method,
          status: payment.status === "failed" ? "FAILED" : "INITIATED",
          failureReason: payment.errorDescription,
          rawMetadata: JSON.parse(JSON.stringify(payment.rawMetadata)),
        },
        update: {
          status: payment.status === "failed" ? "FAILED" : "INITIATED",
          failureReason: payment.errorDescription,
        },
      });
      return tx.purchaseOrder.update({
        where: { id: po.id },
        data: {
          providerPaymentId: payment.providerPaymentId,
          status: payment.status === "failed" ? "PAYMENT_FAILED" : "PAYMENT_PENDING",
        },
      });
    });
    return { status: "pending_capture", purchaseOrder: updated };
  }

  const product = getProductById(po.productId);
  if (!product) {
    throw new BillingBusinessRuleError("Product definition missing.", 500);
  }

  const now = new Date();
  const txOutcome = await db.$transaction(async (tx) => {
    const rawTx = tx as unknown as {
      $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    };
    if (typeof rawTx.$executeRaw === "function") {
      await rawTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`purchase:${po.id}`}, 0))`;
    }

    const freshPo = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
    if (freshPo.status === "ENTITLEMENT_GRANTED") {
      return { alreadyGranted: true as const, purchaseOrder: freshPo };
    }

    await tx.paymentTransaction.upsert({
      where: { providerPaymentId: payment.providerPaymentId },
      create: {
        userId: po.userId,
        purchaseOrderId: po.id,
        subscriptionId: po.subscriptionId,
        provider: gateway.providerName,
        providerPaymentId: payment.providerPaymentId,
        providerOrderId: payment.providerOrderId,
        providerInvoiceId: payment.providerInvoiceId,
        amountPaise: payment.amountPaise,
        currency: payment.currency,
        method: payment.method,
        status: payment.status === "captured" ? "CAPTURED" : "AUTHORIZED",
        rawMetadata: JSON.parse(JSON.stringify(payment.rawMetadata)),
      },
      update: {
        status: payment.status === "captured" ? "CAPTURED" : "AUTHORIZED",
        method: payment.method,
      },
    });

    await tx.purchaseOrder.update({
      where: { id: po.id },
      data: {
        status: "ENTITLEMENT_GRANT_PENDING",
        providerPaymentId: payment.providerPaymentId,
        verifiedAt: now,
      },
    });

    if (product.kind === "SUBSCRIPTION" && product.planTier && product.billingInterval) {
      await activateSubscriptionCycleTx(tx, {
        userId: po.userId,
        planTier: product.planTier as Exclude<CanonicalPlanTier, "FREE">,
        billingInterval: product.billingInterval,
        provider: gateway.providerName,
        providerSubscriptionId: po.providerSubscriptionId,
        providerCustomerId: subDetails?.providerCustomerId ?? null,
        gatewayPlanId: subDetails?.gatewayPlanId ?? null,
        paymentMethodType: payment.method,
        providerPaymentId: payment.providerPaymentId,
        periodStart: subDetails?.currentStart ?? now,
        periodEnd: subDetails?.currentEnd ?? null,
        eventTimestamp: now,
        purchaseOrderId: po.id,
      });
    } else {
      await grantOneTimePurchaseEntitlementsTx(tx, {
        userId: po.userId,
        purchaseOrderId: po.id,
        productId: po.productId,
        activatedAt: now,
      });
    }

    const grantedPo = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
    return { alreadyGranted: false as const, purchaseOrder: grantedPo };
  });

  if (txOutcome.alreadyGranted) {
    return { status: "already_granted", purchaseOrder: txOutcome.purchaseOrder };
  }

  // If this checkout replaced an older subscription (e.g. UPI upgrade), cancel the old
  // recurring mandate outside the DB tx and record cleanup status durably for retry if transient error occurs.
  await cancelSupersededSubscriptionIfNeeded(txOutcome.purchaseOrder, gateway);

  return { status: "granted", purchaseOrder: txOutcome.purchaseOrder };
}

async function cancelSupersededSubscriptionIfNeeded(
  po: PurchaseOrder | null | undefined,
  gateway: PaymentGateway
): Promise<void> {
  if (!po) return;
  const meta = (po.metadata as Record<string, unknown> | null) ?? null;
  const replaceSubId =
    meta && typeof meta.replaceSubscriptionId === "string" ? meta.replaceSubscriptionId : null;
  if (!replaceSubId || replaceSubId === po.providerSubscriptionId || meta?.replacementCancelledAt) {
    return;
  }
  try {
    await gateway.cancelSubscription(replaceSubId, false);
    await db.purchaseOrder
      .update({
        where: { id: po.id },
        data: {
          metadata: {
            ...meta,
            replacementCancelledAt: new Date().toISOString(),
            replacementCancelPending: false,
          },
        },
      })
      .catch(() => undefined);
  } catch (err) {
    await db.purchaseOrder
      .update({
        where: { id: po.id },
        data: {
          metadata: {
            ...meta,
            replacementCancelPending: true,
            replacementCancelError: err instanceof Error ? err.message : String(err),
          },
        },
      })
      .catch(() => undefined);
  }
}

export interface ProcessWebhookResult {
  status: "processed" | "duplicate_ignored" | "ignored_stale" | "ignored_unhandled";
  eventId: string;
  eventType: string;
  userId: string | null;
}

/**
 * Reverses unconsumed entitlements on a refunded/disputed PurchaseOrder inside `tx`.
 * Never touches unrelated subscription cycles or separate purchased packs.
 */
async function reverseEntitlementsForPurchaseTx(
  tx: Prisma.TransactionClient,
  input: {
    purchaseOrderId: string;
    userId: string;
    eventType: "REFUND_ADJUSTMENT" | "CHARGEBACK_ADJUSTMENT";
    refundRatio: number; // 1 = full reversal of remaining credits, < 1 = proportional partial reversal
    reason: string;
    idempotencyKeyPrefix: string;
    freezeOnly?: boolean;
  }
): Promise<void> {
  const buckets = await tx.entitlementBucket.findMany({
    where: { purchaseOrderId: input.purchaseOrderId, status: { in: ["ACTIVE", "FROZEN"] } },
  });

  for (const bucket of buckets) {
    // Only unreserved balance can be revoked immediately without breaking in-flight holds;
    // any active reservedQuantity will settle as unused/consumed when finalized/released.
    const unreserved = Math.max(0, bucket.remainingQuantity - bucket.reservedQuantity);
    const targetRevoke = input.freezeOnly
      ? 0
      : input.refundRatio >= 0.999
        ? unreserved
        : Math.min(unreserved, Math.floor(bucket.initialQuantity * input.refundRatio));

    const nextRemaining = Math.max(bucket.reservedQuantity, bucket.remainingQuantity - targetRevoke);
    const nextStatus = input.freezeOnly
      ? "FROZEN"
      : input.refundRatio >= 0.999 || nextRemaining === 0
        ? "REVOKED"
        : bucket.status;

    await tx.entitlementBucket.update({
      where: { id: bucket.id },
      data: {
        remainingQuantity: nextRemaining,
        status: nextStatus,
      },
    });

    if (targetRevoke > 0 || input.freezeOnly) {
      await createLedgerEntryIdempotentTx(tx, {
        userId: input.userId,
        resourceType: bucket.resourceType,
        eventType: input.eventType,
        status: "APPLIED",
        quantityDelta: -targetRevoke,
        bucketId: bucket.id,
        entitlementSource: bucket.sourceType,
        productId: bucket.productId,
        purchaseOrderId: input.purchaseOrderId,
        reason: input.reason,
        idempotencyKey: `${input.idempotencyKeyPrefix}:${bucket.id}`,
      });
    }
  }

  // On full refund or lost chargeback of a paid subscription purchase, revoke active subscription tier
  if (!input.freezeOnly && input.refundRatio >= 0.999) {
    const po = await tx.purchaseOrder.findUnique({
      where: { id: input.purchaseOrderId },
      select: { productKind: true, providerSubscriptionId: true },
    });
    if (po?.productKind === "SUBSCRIPTION") {
      const sub = await tx.subscription.findUnique({ where: { userId: input.userId } });
      if (
        sub &&
        (!po.providerSubscriptionId ||
          !sub.externalSubscriptionId ||
          sub.externalSubscriptionId === po.providerSubscriptionId)
      ) {
        const now = new Date();
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            plan: "FREE",
            status: "CANCELLED",
            cancelAtPeriodEnd: false,
            pendingPlan: null,
            pendingBillingInterval: null,
            graceUntil: null,
            canceledAt: now,
            currentPeriodEnd: now,
          },
        });
        await ensureCurrentEntitlementCycleTx(tx, input.userId, now);
      }
    }
  }
}

/**
 * Verifies and processes incoming Razorpay webhooks idempotently, safely handling
 * duplicates, out-of-order deliveries, subscriptions, one-time orders, refunds,
 * and chargeback disputes.
 */
export async function processRazorpayWebhookEvent(
  rawBody: string,
  signatureHeader: string | null | undefined,
  eventIdHeader?: string | null,
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<ProcessWebhookResult> {
  gateway.verifyWebhookSignature(rawBody, signatureHeader);

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    throw new BillingSignatureError("Invalid JSON in Razorpay webhook payload.");
  }

  const eventType = typeof payload.event === "string" ? payload.event.trim() : "";
  if (!eventType || typeof payload.payload !== "object" || payload.payload === null) {
    throw new BillingSignatureError("Malformed Razorpay webhook event structure.");
  }

  const payloadHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  const eventId =
    (eventIdHeader && eventIdHeader.trim()) ||
    (typeof payload.id === "string" && payload.id.trim()) ||
    `rzp:${eventType}:${payloadHash.slice(0, 24)}`;

  const eventCreatedAt =
    typeof payload.created_at === "number" && Number.isFinite(payload.created_at)
      ? new Date(payload.created_at * 1000)
      : new Date();

  const inner = payload.payload as Record<string, { entity?: Record<string, unknown> } | undefined>;
  const paymentEntity = inner.payment?.entity ?? null;
  const orderEntity = inner.order?.entity ?? null;
  const subEntity = inner.subscription?.entity ?? null;
  const refundEntity = inner.refund?.entity ?? null;
  const disputeEntity = inner.dispute?.entity ?? null;

  const txOutcome = await db.$transaction(async (tx) => {
    const rawTx = tx as unknown as {
      $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    };
    if (typeof rawTx.$executeRaw === "function") {
      await rawTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`razorpay-webhook:${eventId}`}, 0))`;
    }

    const existingEvent = await tx.billingWebhookEvent.findUnique({
      where: { externalEventId: eventId },
    });
    if (existingEvent) {
      return {
        result: {
          status: "duplicate_ignored",
          eventId,
          eventType,
          userId: existingEvent.userId ?? null,
        } satisfies ProcessWebhookResult,
        activatedPo: null as PurchaseOrder | null,
      };
    }

    const subId =
      (typeof subEntity?.id === "string" ? subEntity.id : null) ||
      (typeof paymentEntity?.subscription_id === "string" ? paymentEntity.subscription_id : null);
    const orderId =
      (typeof orderEntity?.id === "string" ? orderEntity.id : null) ||
      (typeof paymentEntity?.order_id === "string" ? paymentEntity.order_id : null);
    const paymentId =
      (typeof paymentEntity?.id === "string" ? paymentEntity.id : null) ||
      (typeof refundEntity?.payment_id === "string" ? refundEntity.payment_id : null) ||
      (typeof disputeEntity?.payment_id === "string" ? disputeEntity.payment_id : null);

    const notes =
      (subEntity?.notes as Record<string, unknown> | undefined) ??
      (orderEntity?.notes as Record<string, unknown> | undefined) ??
      (paymentEntity?.notes as Record<string, unknown> | undefined) ??
      {};

    let targetPo =
      (typeof notes.purchaseOrderId === "string"
        ? await tx.purchaseOrder.findUnique({ where: { id: notes.purchaseOrderId } })
        : null) ||
      (orderId
        ? await tx.purchaseOrder.findUnique({ where: { providerOrderId: orderId } })
        : null) ||
      (subId
        ? await tx.purchaseOrder.findFirst({
            where: { providerSubscriptionId: subId },
            orderBy: { createdAt: "desc" },
          })
        : null);

    let targetSub =
      (subId
        ? await tx.subscription.findUnique({ where: { externalSubscriptionId: subId } })
        : null) ||
      (targetPo?.userId
        ? await tx.subscription.findUnique({ where: { userId: targetPo.userId } })
        : null) ||
      (typeof notes.userId === "string"
        ? await tx.subscription.findUnique({ where: { userId: notes.userId } })
        : null);

    let resolvedUserId: string | null =
      targetPo?.userId ??
      targetSub?.userId ??
      (typeof notes.userId === "string" ? notes.userId : null);

    if (!resolvedUserId && paymentId) {
      const ptx = await tx.paymentTransaction.findUnique({
        where: { providerPaymentId: paymentId },
      });
      if (ptx) {
        resolvedUserId = ptx.userId;
        if (!targetPo && ptx.purchaseOrderId) {
          targetPo = await tx.purchaseOrder.findUnique({ where: { id: ptx.purchaseOrderId } });
        }
        if (!targetSub && ptx.subscriptionId) {
          targetSub = await tx.subscription.findUnique({ where: { id: ptx.subscriptionId } });
        }
      }
    }

    const isSubLifecycleEvent = eventType.startsWith("subscription.");

    // Prevent late lifecycle events from a superseded subscription (e.g. sub_old.cancelled arriving
    // after sub_new became active) from clobbering the user's current active subscription.
    const poMeta = (targetPo?.metadata as Record<string, unknown> | null) ?? null;
    const isReplacementSubEvent = Boolean(
      subId &&
        targetSub?.externalSubscriptionId &&
        targetPo?.providerSubscriptionId === subId &&
        poMeta?.replaceSubscriptionId === targetSub.externalSubscriptionId
    );
    const isSupersededSubLifecycleEvent = Boolean(
      isSubLifecycleEvent &&
        subId &&
        targetSub?.externalSubscriptionId &&
        targetSub.externalSubscriptionId !== subId &&
        !isReplacementSubEvent &&
        ["subscription.cancelled", "subscription.completed", "subscription.expired", "subscription.halted", "subscription.paused", "subscription.pending"].includes(eventType)
    );

    if (
      isSupersededSubLifecycleEvent ||
      (isSubLifecycleEvent &&
        targetSub?.lastWebhookEventAt &&
        typeof payload.created_at === "number" &&
        eventCreatedAt.getTime() < targetSub.lastWebhookEventAt.getTime())
    ) {
      await tx.billingWebhookEvent.create({
        data: {
          provider: "razorpay",
          externalEventId: eventId,
          eventType,
          eventCreatedAt,
          status: "IGNORED_STALE",
          userId: resolvedUserId,
          payloadHash,
        },
      });
      return {
        result: {
          status: "ignored_stale",
          eventId,
          eventType,
          userId: resolvedUserId,
        } satisfies ProcessWebhookResult,
        activatedPo: null as PurchaseOrder | null,
      };
    }

    const resolveTierAndIntervalFromSub = (): {
      tier: Exclude<CanonicalPlanTier, "FREE">;
      interval: BillingInterval;
    } => {
      const gatewayPlanId = typeof subEntity?.plan_id === "string" ? subEntity.plan_id : null;
      if (gatewayPlanId) {
        for (const t of ["PLUS", "PRO"] as const) {
          for (const iv of ["month", "year"] as const) {
            if (gateway.resolveSubscriptionPlanId(t, iv) === gatewayPlanId) {
              return { tier: t, interval: iv };
            }
          }
        }
      }
      const noteTier = normalizeToCanonicalPlanTier(
        (typeof notes.planTier === "string" ? notes.planTier : null) ??
          targetSub?.pendingPlan ??
          targetSub?.plan
      );
      const tier: Exclude<CanonicalPlanTier, "FREE"> = noteTier === "PRO" ? "PRO" : "PLUS";
      const interval: BillingInterval =
        notes.billingInterval === "year" ||
        targetSub?.pendingBillingInterval === "year" ||
        targetSub?.billingInterval === "year"
          ? "year"
          : "month";
      return { tier, interval };
    };

    let activatedPo: PurchaseOrder | null = null;

    switch (eventType) {
      case "payment.captured":
      case "order.paid": {
        const capturedCurrency =
          typeof paymentEntity?.currency === "string"
            ? paymentEntity.currency.toUpperCase()
            : BILLING_CURRENCY;
        const capturedAmount =
          typeof paymentEntity?.amount === "number" ? paymentEntity.amount : targetPo?.amountPaise ?? 0;

        if (paymentEntity && paymentId && resolvedUserId) {
          await tx.paymentTransaction.upsert({
            where: { providerPaymentId: paymentId },
            create: {
              userId: resolvedUserId,
              purchaseOrderId: targetPo?.id ?? null,
              subscriptionId: targetSub?.id ?? null,
              provider: "razorpay",
              providerPaymentId: paymentId,
              providerOrderId: orderId,
              providerInvoiceId:
                typeof paymentEntity.invoice_id === "string" ? paymentEntity.invoice_id : null,
              amountPaise: capturedAmount,
              currency: capturedCurrency,
              method: typeof paymentEntity.method === "string" ? paymentEntity.method : null,
              status: "CAPTURED",
            },
            update: {
              status: "CAPTURED",
              method: typeof paymentEntity.method === "string" ? paymentEntity.method : null,
            },
          });
        }

        const terminalForGrant = new Set<PurchaseOrderStatus>([
          "CANCELLED",
          "REFUND_PENDING",
          "REFUND_COMPLETED",
          "PARTIALLY_REFUNDED",
          "DISPUTED",
          "CHARGEBACK",
        ]);
        if (targetPo && targetPo.productKind !== "SUBSCRIPTION" && targetPo.status !== "ENTITLEMENT_GRANTED") {
          if (
            !terminalForGrant.has(targetPo.status) &&
            capturedCurrency === BILLING_CURRENCY &&
            capturedAmount === targetPo.amountPaise
          ) {
            await grantOneTimePurchaseEntitlementsTx(tx, {
              userId: targetPo.userId,
              purchaseOrderId: targetPo.id,
              productId: targetPo.productId,
              activatedAt: eventCreatedAt,
            });
          } else if (!terminalForGrant.has(targetPo.status)) {
            await tx.purchaseOrder.update({
              where: { id: targetPo.id },
              data: { status: "RECONCILIATION_REQUIRED" },
            });
          }
        }
        break;
      }

      case "payment.failed": {
        if (paymentEntity && paymentId && resolvedUserId) {
          await tx.paymentTransaction.upsert({
            where: { providerPaymentId: paymentId },
            create: {
              userId: resolvedUserId,
              purchaseOrderId: targetPo?.id ?? null,
              subscriptionId: targetSub?.id ?? null,
              provider: "razorpay",
              providerPaymentId: paymentId,
              providerOrderId: orderId,
              amountPaise: typeof paymentEntity.amount === "number" ? paymentEntity.amount : 0,
              currency: typeof paymentEntity.currency === "string" ? paymentEntity.currency : "INR",
              method: typeof paymentEntity.method === "string" ? paymentEntity.method : null,
              status: "FAILED",
              failureReason:
                typeof paymentEntity.error_description === "string"
                  ? paymentEntity.error_description
                  : "Payment failed",
            },
            update: {
              status: "FAILED",
              failureReason:
                typeof paymentEntity.error_description === "string"
                  ? paymentEntity.error_description
                  : "Payment failed",
            },
          });
        }
        if (
          targetPo &&
          !["ENTITLEMENT_GRANTED", "REFUND_COMPLETED", "DISPUTED", "CHARGEBACK", "CANCELLED"].includes(
            targetPo.status
          )
        ) {
          await tx.purchaseOrder.update({
            where: { id: targetPo.id },
            data: { status: "PAYMENT_FAILED", providerPaymentId: paymentId },
          });
        }
        break;
      }

      case "subscription.authenticated":
      case "subscription.activated":
      case "subscription.charged": {
        if (resolvedUserId) {
          const entityStatus = typeof subEntity?.status === "string" ? subEntity.status.toLowerCase() : "";
          const payAmount = typeof paymentEntity?.amount === "number" ? paymentEntity.amount : null;
          // UPI Autopay mandate authentication can emit a ₹1–₹5 refundable verification payment
          // (`subscription.authenticated` while entity status is still `authenticated`, not `active`).
          const isMandateAuthOnly =
            eventType === "subscription.authenticated" &&
            entityStatus === "authenticated" &&
            payAmount !== null &&
            targetPo !== null &&
            payAmount < targetPo.amountPaise;

          if (isMandateAuthOnly) {
            if (paymentEntity && paymentId) {
              await tx.paymentTransaction.upsert({
                where: { providerPaymentId: paymentId },
                create: {
                  userId: resolvedUserId,
                  purchaseOrderId: targetPo?.id ?? null,
                  subscriptionId: targetSub?.id ?? null,
                  provider: "razorpay",
                  providerPaymentId: paymentId,
                  providerOrderId: orderId,
                  providerInvoiceId:
                    typeof paymentEntity.invoice_id === "string" ? paymentEntity.invoice_id : null,
                  amountPaise: payAmount,
                  currency: typeof paymentEntity.currency === "string" ? paymentEntity.currency : "INR",
                  method: typeof paymentEntity.method === "string" ? paymentEntity.method : null,
                  status: "AUTHORIZED",
                },
                update: { status: "AUTHORIZED" },
              });
            }
            if (targetPo && targetPo.status === "PAYMENT_INITIATED") {
              await tx.purchaseOrder.update({
                where: { id: targetPo.id },
                data: { status: "PAYMENT_PENDING", providerPaymentId: paymentId },
              });
            }
            break;
          }

          const { tier, interval } = resolveTierAndIntervalFromSub();
          const periodStart =
            typeof subEntity?.current_start === "number"
              ? new Date(subEntity.current_start * 1000)
              : eventCreatedAt;
          const periodEnd =
            typeof subEntity?.current_end === "number"
              ? new Date(subEntity.current_end * 1000)
              : addCalendarMonthsUtc(periodStart, interval === "year" ? 12 : 1);

          const poIdForActivation =
            targetPo && targetPo.status !== "ENTITLEMENT_GRANTED" && targetPo.status !== "CANCELLED"
              ? targetPo.id
              : null;

          const activatedSubId = await activateSubscriptionCycleTx(tx, {
            userId: resolvedUserId,
            planTier: tier,
            billingInterval: interval,
            provider: "razorpay",
            providerSubscriptionId: subId,
            providerCustomerId:
              typeof subEntity?.customer_id === "string" ? subEntity.customer_id : null,
            gatewayPlanId: typeof subEntity?.plan_id === "string" ? subEntity.plan_id : null,
            paymentMethodType:
              typeof paymentEntity?.method === "string" ? paymentEntity.method : null,
            providerPaymentId: paymentId,
            periodStart,
            periodEnd,
            eventTimestamp: eventCreatedAt,
            purchaseOrderId: poIdForActivation,
          });

          if (targetPo && poIdForActivation) {
            activatedPo = await tx.purchaseOrder.findUnique({ where: { id: targetPo.id } });
          }

          if (paymentEntity && paymentId) {
            await tx.paymentTransaction.upsert({
              where: { providerPaymentId: paymentId },
              create: {
                userId: resolvedUserId,
                purchaseOrderId: targetPo?.id ?? null,
                subscriptionId: activatedSubId,
                provider: "razorpay",
                providerPaymentId: paymentId,
                providerOrderId: orderId,
                providerInvoiceId:
                  typeof paymentEntity.invoice_id === "string" ? paymentEntity.invoice_id : null,
                amountPaise: typeof paymentEntity.amount === "number" ? paymentEntity.amount : 0,
                currency: typeof paymentEntity.currency === "string" ? paymentEntity.currency : "INR",
                method: typeof paymentEntity.method === "string" ? paymentEntity.method : null,
                status: "CAPTURED",
              },
              update: { status: "CAPTURED" },
            });
          }
        }
        break;
      }

      case "subscription.pending": {
        if (targetSub && resolvedUserId) {
          await tx.subscription.update({
            where: { id: targetSub.id },
            data: {
              status: "PAST_DUE",
              graceUntil: targetSub.graceUntil ?? new Date(eventCreatedAt.getTime() + RENEWAL_GRACE_MS),
              lastWebhookEventAt: eventCreatedAt,
            },
          });
        }
        break;
      }

      case "subscription.halted":
      case "subscription.paused": {
        if (targetSub && resolvedUserId) {
          await tx.subscription.update({
            where: { id: targetSub.id },
            data: {
              status: eventType === "subscription.paused" ? "PAUSED" : "PAST_DUE",
              graceUntil: null,
              lastWebhookEventAt: eventCreatedAt,
            },
          });
          // Return entitlement cycle to FREE while preserving purchased transcription & exam packs
          await ensureCurrentEntitlementCycleTx(tx, resolvedUserId, eventCreatedAt);
        }
        break;
      }

      case "subscription.cancelled":
      case "subscription.completed":
      case "subscription.expired": {
        if (targetSub && resolvedUserId) {
          const periodEnd =
            typeof subEntity?.current_end === "number"
              ? new Date(subEntity.current_end * 1000)
              : targetSub.currentPeriodEnd;
          const stillInPaidPeriod = Boolean(
            eventType === "subscription.cancelled" &&
              periodEnd &&
              periodEnd.getTime() > eventCreatedAt.getTime()
          );

          await tx.subscription.update({
            where: { id: targetSub.id },
            data: {
              plan: stillInPaidPeriod ? targetSub.plan : "FREE",
              status: eventType === "subscription.expired" || eventType === "subscription.completed"
                ? "EXPIRED"
                : "CANCELLED",
              cancelAtPeriodEnd: stillInPaidPeriod,
              canceledAt: eventCreatedAt,
              graceUntil: null,
              ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
              lastWebhookEventAt: eventCreatedAt,
            },
          });
          await ensureCurrentEntitlementCycleTx(tx, resolvedUserId, eventCreatedAt);
        }
        break;
      }

      case "refund.created":
      case "refund.processed":
      case "refund.failed": {
        if (refundEntity && typeof refundEntity.id === "string" && resolvedUserId) {
          const providerRefundId = refundEntity.id;
          const amountPaise = typeof refundEntity.amount === "number" ? refundEntity.amount : 0;
          const refundStatus =
            eventType === "refund.processed"
              ? "PROCESSED"
              : eventType === "refund.failed"
                ? "FAILED"
                : "PENDING";

          const ptx = paymentId
            ? await tx.paymentTransaction.findUnique({ where: { providerPaymentId: paymentId } })
            : null;
          const existingRefundBefore = await tx.refundRecord.findUnique({
            where: { providerRefundId },
            select: { status: true },
          });

          await tx.refundRecord.upsert({
            where: { providerRefundId },
            create: {
              userId: resolvedUserId,
              purchaseOrderId: targetPo?.id ?? ptx?.purchaseOrderId ?? null,
              paymentTransactionId: ptx?.id ?? null,
              provider: "razorpay",
              providerRefundId,
              kind:
                ptx && amountPaise < ptx.amountPaise ? "PARTIAL_REFUND" : "REFUND",
              amountPaise,
              status: refundStatus,
              reason: "Gateway refund webhook",
              processedAt: refundStatus === "PROCESSED" ? eventCreatedAt : null,
            },
            update: {
              status: refundStatus,
              ...(refundStatus === "PROCESSED" ? { processedAt: eventCreatedAt } : {}),
            },
          });

          if (refundStatus === "PROCESSED" && ptx && existingRefundBefore?.status !== "PROCESSED") {
            const totalRefunded = Math.min(ptx.amountPaise, ptx.refundedPaise + amountPaise);
            const isFull = totalRefunded >= ptx.amountPaise;
            await tx.paymentTransaction.update({
              where: { id: ptx.id },
              data: {
                refundedPaise: totalRefunded,
                status: isFull ? "REFUNDED" : "PARTIALLY_REFUNDED",
              },
            });

            const poId = targetPo?.id ?? ptx.purchaseOrderId;
            if (poId) {
              await tx.purchaseOrder.update({
                where: { id: poId },
                data: { status: isFull ? "REFUND_COMPLETED" : "PARTIALLY_REFUNDED" },
              });
              await reverseEntitlementsForPurchaseTx(tx, {
                purchaseOrderId: poId,
                userId: resolvedUserId,
                eventType: "REFUND_ADJUSTMENT",
                refundRatio: ptx.amountPaise > 0 ? amountPaise / ptx.amountPaise : 1,
                reason: `Refund processed (${providerRefundId})`,
                idempotencyKeyPrefix: `refund:${providerRefundId}`,
              });
            }
          } else if (refundStatus === "FAILED" && (targetPo?.id ?? ptx?.purchaseOrderId)) {
            const failedPoId = targetPo?.id ?? ptx?.purchaseOrderId;
            if (failedPoId) {
              const currentPo = await tx.purchaseOrder.findUnique({
                where: { id: failedPoId },
                select: { status: true },
              });
              if (currentPo?.status === "REFUND_PENDING") {
                await tx.purchaseOrder.update({
                  where: { id: failedPoId },
                  data: { status: "ENTITLEMENT_GRANTED" },
                });
              }
            }
          }
        }
        break;
      }

      case "payment.dispute.created":
      case "payment.dispute.lost":
      case "payment.dispute.won": {
        if (disputeEntity && resolvedUserId) {
          const disputeId = typeof disputeEntity.id === "string" ? disputeEntity.id : eventId;
          const ptx = paymentId
            ? await tx.paymentTransaction.findUnique({ where: { providerPaymentId: paymentId } })
            : null;
          const poId = targetPo?.id ?? ptx?.purchaseOrderId ?? null;

          if (eventType === "payment.dispute.created") {
            if (ptx) {
              await tx.paymentTransaction.update({ where: { id: ptx.id }, data: { status: "DISPUTED" } });
            }
            if (poId) {
              await tx.purchaseOrder.update({ where: { id: poId }, data: { status: "DISPUTED" } });
              await reverseEntitlementsForPurchaseTx(tx, {
                purchaseOrderId: poId,
                userId: resolvedUserId,
                eventType: "CHARGEBACK_ADJUSTMENT",
                refundRatio: 1,
                reason: `Payment dispute opened (${disputeId})`,
                idempotencyKeyPrefix: `dispute-open:${disputeId}`,
                freezeOnly: true,
              });
            }
          } else if (eventType === "payment.dispute.lost") {
            if (ptx) {
              await tx.paymentTransaction.update({ where: { id: ptx.id }, data: { status: "CHARGEBACK" } });
            }
            if (poId) {
              await tx.purchaseOrder.update({ where: { id: poId }, data: { status: "CHARGEBACK" } });
              await reverseEntitlementsForPurchaseTx(tx, {
                purchaseOrderId: poId,
                userId: resolvedUserId,
                eventType: "CHARGEBACK_ADJUSTMENT",
                refundRatio: 1,
                reason: `Chargeback lost (${disputeId})`,
                idempotencyKeyPrefix: `dispute-lost:${disputeId}`,
              });
            }
          } else if (eventType === "payment.dispute.won") {
            if (ptx) {
              await tx.paymentTransaction.update({ where: { id: ptx.id }, data: { status: "CAPTURED" } });
            }
            if (poId) {
              await tx.purchaseOrder.update({
                where: { id: poId },
                data: { status: "ENTITLEMENT_GRANTED" },
              });
              await tx.entitlementBucket.updateMany({
                where: { purchaseOrderId: poId, status: "FROZEN" },
                data: { status: "ACTIVE" },
              });
            }
          }
        }
        break;
      }

      default: {
        await tx.billingWebhookEvent.create({
          data: {
            provider: "razorpay",
            externalEventId: eventId,
            eventType,
            eventCreatedAt,
            status: "IGNORED_UNHANDLED",
            userId: resolvedUserId,
            payloadHash,
          },
        });
        return {
          result: {
            status: "ignored_unhandled",
            eventId,
            eventType,
            userId: resolvedUserId,
          } satisfies ProcessWebhookResult,
          activatedPo: null as PurchaseOrder | null,
        };
      }
    }

    await tx.billingWebhookEvent.create({
      data: {
        provider: "razorpay",
        externalEventId: eventId,
        eventType,
        eventCreatedAt,
        status: "PROCESSED",
        userId: resolvedUserId,
        payloadHash,
      },
    });

    return {
      result: {
        status: "processed",
        eventId,
        eventType,
        userId: resolvedUserId,
      } satisfies ProcessWebhookResult,
      activatedPo,
    };
  });

  if (txOutcome.activatedPo) {
    await cancelSupersededSubscriptionIfNeeded(txOutcome.activatedPo, gateway);
  }

  return txOutcome.result;
}

/**
 * Cancels a user's active paid subscription. Default `cancelAtPeriodEnd = true`
 * stops future renewals while preserving paid access until `currentPeriodEnd`.
 * Purchased transcription credits and active exam packs are NEVER erased.
 */
export async function cancelUserSubscription(
  userId: string,
  options: { immediate?: boolean } = {},
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<{
  cancelled: boolean;
  cancelAtPeriodEnd: boolean;
  paidThrough: string | null;
}> {
  const sub = await db.subscription.findUnique({ where: { userId } });
  if (!sub || sub.plan === "FREE") {
    throw new BillingBusinessRuleError("No active paid subscription to cancel.", 400, "NO_PAID_SUBSCRIPTION");
  }

  const cancelAtPeriodEnd = !options.immediate;

  if (sub.externalSubscriptionId && sub.provider === gateway.providerName && gateway.isConfigured()) {
    await gateway.cancelSubscription(sub.externalSubscriptionId, cancelAtPeriodEnd);
  }

  const now = new Date();
  const updated = await db.$transaction(async (tx) => {
    const next = await tx.subscription.update({
      where: { id: sub.id },
      data: {
        ...(cancelAtPeriodEnd ? {} : { plan: "FREE" }),
        status: "CANCELLED",
        cancelAtPeriodEnd,
        canceledAt: now,
        pendingPlan: null,
        pendingBillingInterval: null,
      },
    });
    await ensureCurrentEntitlementCycleTx(tx, userId, now);
    return next;
  });

  return {
    cancelled: true,
    cancelAtPeriodEnd: updated.cancelAtPeriodEnd,
    paidThrough: updated.currentPeriodEnd ? updated.currentPeriodEnd.toISOString() : null,
  };
}

/**
 * Handles deterministic Upgrade / Downgrade transitions.
 * - Downgrades (Pro -> Plus, or Paid -> Free) are scheduled cleanly for period end
 *   so paid access continues and existing user data / purchased credits are preserved.
 * - Upgrades (Free -> Plus/Pro, or Plus -> Pro) respect Razorpay's UPI Autopay
 *   plan-update constraint by initiating a safe checkout that cancels any prior
 *   subscription on verification, or using gateway `PATCH` for supported card/eNACH plans.
 */
export async function changeUserSubscriptionPlan(
  input: {
    userId: string;
    userEmail: string;
    targetTier: CanonicalPlanTier;
    targetInterval?: BillingInterval;
  },
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<
  | { action: "scheduled_downgrade"; effectiveAt: string | null; targetTier: CanonicalPlanTier }
  | { action: "upgraded_in_place"; targetTier: CanonicalPlanTier }
  | { action: "checkout_required"; checkout: CreateCheckoutResult }
> {
  const sub = await db.subscription.findUnique({ where: { userId: input.userId } });
  const currentTier = normalizeToCanonicalPlanTier(sub?.plan);
  const targetInterval: BillingInterval = input.targetInterval ?? "month";

  if (input.targetTier === "FREE") {
    const res = await cancelUserSubscription(input.userId, { immediate: false }, gateway);
    return {
      action: "scheduled_downgrade",
      effectiveAt: res.paidThrough,
      targetTier: "FREE",
    };
  }

  const isDowngrade =
    PLAN_RANK[input.targetTier] < PLAN_RANK[currentTier] &&
    sub?.status === "ACTIVE";

  if (isDowngrade && sub) {
    if (sub.externalSubscriptionId && sub.provider === gateway.providerName && gateway.isConfigured()) {
      await gateway
        .updateSubscriptionPlan({
          providerSubscriptionId: sub.externalSubscriptionId,
          tier: input.targetTier,
          interval: targetInterval,
          scheduleAt: "cycle_end",
        })
        .catch(() => ({ updated: false }));
    }

    await db.subscription.update({
      where: { id: sub.id },
      data: {
        pendingPlan: input.targetTier as PlanTier,
        pendingBillingInterval: targetInterval,
      },
    });

    return {
      action: "scheduled_downgrade",
      effectiveAt: sub.currentPeriodEnd ? sub.currentPeriodEnd.toISOString() : null,
      targetTier: input.targetTier,
    };
  }

  // Upgrade path
  if (
    sub &&
    sub.status === "ACTIVE" &&
    sub.externalSubscriptionId &&
    sub.provider === gateway.providerName &&
    gateway.isConfigured() &&
    sub.billingInterval === targetInterval &&
    sub.paymentMethodType !== "upi"
  ) {
    const patchRes = await gateway.updateSubscriptionPlan({
      providerSubscriptionId: sub.externalSubscriptionId,
      tier: input.targetTier,
      interval: targetInterval,
      scheduleAt: "now",
    });
    if (patchRes.updated) {
      await db.$transaction(async (tx) => {
        await activateSubscriptionCycleTx(tx, {
          userId: input.userId,
          planTier: input.targetTier as Exclude<CanonicalPlanTier, "FREE">,
          billingInterval: targetInterval,
          provider: gateway.providerName,
          providerSubscriptionId: sub.externalSubscriptionId,
          eventTimestamp: new Date(),
        });
      });
      return { action: "upgraded_in_place", targetTier: input.targetTier };
    }
  }

  const productId = getSubscriptionProductId(input.targetTier, targetInterval);
  const checkout = await createCheckoutSession(
    {
      userId: input.userId,
      userEmail: input.userEmail,
      productId,
      replaceSubscriptionId: sub?.externalSubscriptionId ?? null,
    },
    gateway
  );
  return { action: "checkout_required", checkout };
}

/**
 * Initiates an auditable refund for a PurchaseOrder (admin/authorized flow).
 * Prevents double-refunds and reverses only the specific purchase's unconsumed buckets.
 */
export async function initiatePurchaseRefund(
  input: {
    purchaseOrderId: string;
    amountPaise?: number;
    reason: string;
    initiatedBy: string;
  },
  gateway: PaymentGateway = getDefaultPaymentGateway()
) {
  if (!areRefundsEnabledByPolicy()) {
    throw new RefundsDisabledByPolicyError();
  }

  if (!gateway.isConfigured()) {
    throw new BillingGatewayNotConfiguredError();
  }

  // Atomically validate and claim REFUND_PENDING under an advisory lock so concurrent
  // admin requests cannot submit duplicate refunds to the gateway for the same purchase.
  const claim = await db.$transaction(async (tx) => {
    const rawTx = tx as unknown as {
      $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    };
    if (typeof rawTx.$executeRaw === "function") {
      await rawTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`purchase:${input.purchaseOrderId}`}, 0))`;
    }

    const po = await tx.purchaseOrder.findUnique({
      where: { id: input.purchaseOrderId },
      include: { transactions: true, refunds: true },
    });
    if (!po) {
      throw new PurchaseNotFoundError();
    }
    if (po.status === "REFUND_COMPLETED") {
      throw new BillingBusinessRuleError("This purchase has already been fully refunded.", 409, "ALREADY_REFUNDED");
    }
    if (po.status === "REFUND_PENDING" || po.refunds.some((r) => r.status === "PENDING")) {
      throw new BillingBusinessRuleError(
        "A refund is already pending for this purchase.",
        409,
        "REFUND_ALREADY_PENDING"
      );
    }
    if (po.status === "DISPUTED" || po.status === "CHARGEBACK") {
      throw new BillingBusinessRuleError(
        `Cannot issue refund while purchase is in ${po.status} status.`,
        409,
        "PURCHASE_UNDER_DISPUTE"
      );
    }

    const capturedTx = po.transactions.find(
      (t) => t.status === "CAPTURED" || t.status === "PARTIALLY_REFUNDED"
    );
    if (!capturedTx) {
      throw new BillingBusinessRuleError(
        "No refundable captured payment transaction exists for this purchase.",
        400,
        "NO_CAPTURED_PAYMENT"
      );
    }

    const remainingRefundable = Math.max(0, capturedTx.amountPaise - capturedTx.refundedPaise);
    const targetAmount = input.amountPaise ?? remainingRefundable;
    if (targetAmount <= 0 || targetAmount > remainingRefundable) {
      throw new BillingBusinessRuleError(
        `Refund amount (${targetAmount}) exceeds remaining refundable balance (${remainingRefundable}).`,
        400,
        "INVALID_REFUND_AMOUNT"
      );
    }

    assertPurchaseOrderTransition(po.status, "REFUND_PENDING");
    await tx.purchaseOrder.update({
      where: { id: po.id },
      data: { status: "REFUND_PENDING" },
    });

    return {
      po,
      previousStatus: po.status,
      capturedTx,
      targetAmount,
    };
  });

  let gwRefund;
  try {
    gwRefund = await gateway.issueRefund({
      providerPaymentId: claim.capturedTx.providerPaymentId,
      amountPaise: claim.targetAmount,
      receipt: `ref_${claim.po.id}`.slice(0, 40),
      notes: { purchaseOrderId: claim.po.id, initiatedBy: input.initiatedBy },
    });
  } catch (err) {
    // Release REFUND_PENDING claim if gateway refund call failed before creating a refund
    await db.purchaseOrder
      .update({
        where: { id: claim.po.id },
        data: { status: claim.previousStatus },
      })
      .catch(() => undefined);
    throw err;
  }

  const now = new Date();
  return db.$transaction(async (tx) => {
    const rawTx = tx as unknown as {
      $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    };
    if (typeof rawTx.$executeRaw === "function") {
      await rawTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`purchase:${claim.po.id}`}, 0))`;
    }

    const existingRefund = await tx.refundRecord.findUnique({
      where: { providerRefundId: gwRefund.providerRefundId },
    });
    if (existingRefund) return existingRefund;

    const freshTx =
      (await tx.paymentTransaction.findUnique({
        where: { id: claim.capturedTx.id },
      })) ?? claim.capturedTx;
    const isFull = freshTx.refundedPaise + claim.targetAmount >= freshTx.amountPaise;
    const record = await tx.refundRecord.create({
      data: {
        userId: claim.po.userId,
        purchaseOrderId: claim.po.id,
        paymentTransactionId: freshTx.id,
        provider: gateway.providerName,
        providerRefundId: gwRefund.providerRefundId,
        kind: isFull ? "REFUND" : "PARTIAL_REFUND",
        amountPaise: claim.targetAmount,
        status: gwRefund.status === "processed" ? "PROCESSED" : "PENDING",
        reason: input.reason,
        policyOutcome: isFull ? "FULL_REFUND_UNCONSUMED_REVOKED" : "PARTIAL_REFUND_PROPORTIONAL",
        initiatedBy: input.initiatedBy,
        processedAt: gwRefund.status === "processed" ? now : null,
      },
    });

    await tx.purchaseOrder.update({
      where: { id: claim.po.id },
      data: {
        status:
          gwRefund.status === "processed"
            ? isFull
              ? "REFUND_COMPLETED"
              : "PARTIALLY_REFUNDED"
            : "REFUND_PENDING",
      },
    });

    if (gwRefund.status === "processed") {
      await tx.paymentTransaction.update({
        where: { id: freshTx.id },
        data: {
          refundedPaise: freshTx.refundedPaise + claim.targetAmount,
          status: isFull ? "REFUNDED" : "PARTIALLY_REFUNDED",
        },
      });
      await reverseEntitlementsForPurchaseTx(tx, {
        purchaseOrderId: claim.po.id,
        userId: claim.po.userId,
        eventType: "REFUND_ADJUSTMENT",
        refundRatio: freshTx.amountPaise > 0 ? claim.targetAmount / freshTx.amountPaise : 1,
        reason: input.reason,
        idempotencyKeyPrefix: `refund:${gwRefund.providerRefundId}`,
      });
    }

    return record;
  });
}

/**
 * Reconciles pending/incomplete purchase orders and subscriptions for a user
 * directly against Razorpay APIs to recover from dropped webhooks or timeouts.
 */
export async function reconcileUserBilling(
  userId: string,
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<{ checkedOrders: number; healedOrders: number; syncedSubscription: boolean }> {
  if (!gateway.isConfigured()) {
    return { checkedOrders: 0, healedOrders: 0, syncedSubscription: false };
  }

  const pendingOrders = await db.purchaseOrder.findMany({
    where: {
      userId,
      status: { in: ["PAYMENT_INITIATED", "PAYMENT_PENDING", "RECONCILIATION_REQUIRED"] },
    },
    take: 10,
    orderBy: { createdAt: "desc" },
  });

  let healedOrders = 0;
  for (const po of pendingOrders) {
    if (po.providerOrderId && po.productKind !== "SUBSCRIPTION") {
      const payments = await gateway.fetchOrderPayments(po.providerOrderId).catch(() => []);
      const captured = payments.find(
        (p) => p.status === "captured" && p.currency === BILLING_CURRENCY
      );
      if (captured && captured.amountPaise === po.amountPaise) {
        await db.$transaction(async (tx) => {
          const fresh = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
          if (fresh.status === "ENTITLEMENT_GRANTED" || fresh.status === "CANCELLED") return;
          await tx.paymentTransaction.upsert({
            where: { providerPaymentId: captured.providerPaymentId },
            create: {
              userId: po.userId,
              purchaseOrderId: po.id,
              provider: gateway.providerName,
              providerPaymentId: captured.providerPaymentId,
              providerOrderId: captured.providerOrderId,
              amountPaise: captured.amountPaise,
              currency: captured.currency,
              method: captured.method,
              status: "CAPTURED",
            },
            update: { status: "CAPTURED" },
          });
          await grantOneTimePurchaseEntitlementsTx(tx, {
            userId: po.userId,
            purchaseOrderId: po.id,
            productId: po.productId,
          });
        });
        healedOrders += 1;
      }
    } else if (po.providerSubscriptionId && po.productKind === "SUBSCRIPTION") {
      const product = getProductById(po.productId);
      const remoteSub = await gateway
        .fetchSubscription(po.providerSubscriptionId)
        .catch(() => null);
      if (
        remoteSub &&
        remoteSub.status === "active" &&
        product?.planTier &&
        product.billingInterval &&
        product.planTier !== "FREE"
      ) {
        const tier = product.planTier as Exclude<CanonicalPlanTier, "FREE">;
        const interval = product.billingInterval;
        const healedPo = await db.$transaction(async (tx) => {
          const fresh = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
          if (fresh.status === "ENTITLEMENT_GRANTED" || fresh.status === "CANCELLED") return null;
          await activateSubscriptionCycleTx(tx, {
            userId: po.userId,
            planTier: tier,
            billingInterval: interval,
            provider: gateway.providerName,
            providerSubscriptionId: po.providerSubscriptionId,
            providerCustomerId: remoteSub.providerCustomerId,
            gatewayPlanId: remoteSub.gatewayPlanId,
            periodStart: remoteSub.currentStart ?? new Date(),
            periodEnd: remoteSub.currentEnd,
            eventTimestamp: new Date(),
            purchaseOrderId: po.id,
          });
          return tx.purchaseOrder.findUnique({ where: { id: po.id } });
        });
        if (healedPo) {
          await cancelSupersededSubscriptionIfNeeded(healedPo, gateway);
          healedOrders += 1;
        }
      }
    }
  }

  // Retry deferred replacement-subscription cancellations if any transient failure occurred earlier
  const recentGrantedSubs = await db.purchaseOrder.findMany({
    where: {
      userId,
      productKind: "SUBSCRIPTION",
      status: "ENTITLEMENT_GRANTED",
    },
    take: 5,
    orderBy: { createdAt: "desc" },
  });
  for (const grantedPo of recentGrantedSubs) {
    const meta = (grantedPo.metadata as Record<string, unknown> | null) ?? null;
    if (meta?.replacementCancelPending === true && !meta.replacementCancelledAt) {
      await cancelSupersededSubscriptionIfNeeded(grantedPo, gateway);
    }
  }

  let syncedSubscription = false;
  const sub = await db.subscription.findUnique({ where: { userId } });
  if (sub?.externalSubscriptionId && sub.provider === gateway.providerName) {
    const remote = await gateway.fetchSubscription(sub.externalSubscriptionId).catch(() => null);
    if (remote) {
      const mappedStatus: SubscriptionStatus =
        remote.status === "active"
          ? "ACTIVE"
          : remote.status === "pending" || remote.status === "halted"
            ? "PAST_DUE"
            : remote.status === "paused"
              ? "PAUSED"
              : remote.status === "cancelled"
                ? "CANCELLED"
                : remote.status === "expired" || remote.status === "completed"
                  ? "EXPIRED"
                  : sub.status;
      await db.$transaction(async (tx) => {
        const now = new Date();
        const downgradeToFree =
          mappedStatus === "EXPIRED" ||
          (mappedStatus === "CANCELLED" &&
            (!remote.currentEnd || remote.currentEnd.getTime() <= now.getTime()));
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: mappedStatus,
            ...(downgradeToFree ? { plan: "FREE", cancelAtPeriodEnd: false } : {}),
            ...(remote.currentStart ? { currentPeriodStart: remote.currentStart } : {}),
            ...(remote.currentEnd ? { currentPeriodEnd: remote.currentEnd } : {}),
            lastReconciledAt: now,
          },
        });
        await ensureCurrentEntitlementCycleTx(tx, userId, now);
      });
      syncedSubscription = true;
    }
  }

  return { checkedOrders: pendingOrders.length, healedOrders, syncedSubscription };
}

export interface ComprehensiveBillingSummary {
  gatewayConfigured: boolean;
  gatewayMode?: "unconfigured" | "test" | "live";
  activeProvider: "razorpay";
  razorpayKeyId: string | null;
  subscription: {
    plan: PlanTier;
    canonicalPlan: CanonicalPlanTier;
    planLabel: string;
    status: string;
    provider: string;
    billingInterval: string | null;
    cancelAtPeriodEnd: boolean;
    pendingPlan: PlanTier | null;
    pendingBillingInterval: string | null;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    entitlementCycleStart: string;
    entitlementCycleEnd: string;
    graceUntil: string | null;
  };
  limits: PlanLimits;
  entitlements: UserEntitlementSnapshot;
  storage: {
    usedBytes: number;
    limitBytes: number;
    remainingBytes: number;
    percentUsed: number;
    overLimit: boolean;
  };
  structuralCounts: {
    activeSubjects: number;
    totalTopics: number;
    savedNotes: number;
    groupsJoined: number;
  };
  catalog: {
    version: string;
    currency: "INR";
    subscriptions: CatalogProductDefinition[];
    examPacks: CatalogProductDefinition[];
    transcriptionPacks: CatalogProductDefinition[];
  };
  billingHistory: {
    purchases: Array<{
      id: string;
      productId: string;
      productName: string;
      productKind: string;
      amountPaise: number;
      currency: string;
      status: string;
      provider: string;
      providerRef: string | null;
      createdAt: string;
      grantedAt: string | null;
    }>;
    refunds: Array<{
      id: string;
      purchaseOrderId: string | null;
      kind: string;
      amountPaise: number;
      status: string;
      reason: string | null;
      createdAt: string;
    }>;
    recentLedger: Array<{
      id: string;
      resourceType: string;
      eventType: string;
      quantityDelta: number;
      entitlementSource: string | null;
      reason: string | null;
      createdAt: string;
    }>;
  };
}

/**
 * Aggregates full billing, subscription, separate bucket balances, structural limits,
 * catalog definitions, and purchase/refund/usage history for Settings & Dashboard UI.
 */
export async function getComprehensiveBillingSummary(
  userId: string,
  gateway: PaymentGateway = getDefaultPaymentGateway()
): Promise<ComprehensiveBillingSummary> {
  const [
    entitlements,
    sub,
    storageUsage,
    activeSubjects,
    totalTopics,
    savedNotes,
    groupsJoined,
    purchases,
    refunds,
    recentLedger,
  ] = await Promise.all([
    getUserEntitlementSnapshot(userId),
    db.subscription.findUnique({ where: { userId } }),
    getStorageUsage(userId),
    db.subject.count({
      where: {
        deletedAt: null,
        archivedAt: null,
        workspace: { ownerId: userId, deletedAt: null },
      },
    }),
    db.topic.count({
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
    }),
    db.note.count({
      where: { authorId: userId, deletedAt: null },
    }),
    db.groupMember.count({
      where: { userId, group: { deletedAt: null } },
    }),
    db.purchaseOrder.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 25,
    }),
    db.refundRecord.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 25,
    }),
    db.entitlementLedger.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
  ]);

  const limits = getPlanLimits(entitlements.canonicalPlan);
  const publicKeyId = gateway.getPublicKeyId();
  const gatewayConfigured = gateway.isConfigured();
  const gatewayMode: "unconfigured" | "test" | "live" = !gatewayConfigured
    ? "unconfigured"
    : publicKeyId?.startsWith("rzp_test_")
      ? "test"
      : "live";

  return {
    gatewayConfigured,
    gatewayMode,
    activeProvider: "razorpay",
    razorpayKeyId: publicKeyId,
    subscription: {
      plan: entitlements.rawPlan,
      canonicalPlan: entitlements.canonicalPlan,
      planLabel: limits.label,
      status: entitlements.subscriptionStatus,
      provider: sub?.provider ?? "razorpay",
      billingInterval: sub?.billingInterval ?? null,
      cancelAtPeriodEnd: sub?.cancelAtPeriodEnd ?? false,
      pendingPlan: sub?.pendingPlan ?? null,
      pendingBillingInterval: sub?.pendingBillingInterval ?? null,
      currentPeriodStart: sub?.currentPeriodStart?.toISOString() ?? null,
      currentPeriodEnd: sub?.currentPeriodEnd?.toISOString() ?? null,
      entitlementCycleStart: entitlements.entitlementCycleStart,
      entitlementCycleEnd: entitlements.entitlementCycleEnd,
      graceUntil: sub?.graceUntil?.toISOString() ?? null,
    },
    limits,
    entitlements,
    storage: {
      usedBytes: storageUsage.usedBytes,
      limitBytes: limits.storageBytes,
      remainingBytes: Math.max(0, limits.storageBytes - storageUsage.usedBytes),
      percentUsed:
        limits.storageBytes > 0
          ? Math.min(100, Math.round((storageUsage.usedBytes / limits.storageBytes) * 100))
          : 100,
      overLimit: storageUsage.usedBytes > limits.storageBytes,
    },
    structuralCounts: {
      activeSubjects,
      totalTopics,
      savedNotes,
      groupsJoined,
    },
    catalog: {
      version: CATALOG_VERSION,
      currency: BILLING_CURRENCY,
      subscriptions: listSubscriptionProducts(),
      examPacks: listExamPackProducts(),
      transcriptionPacks: listTranscriptionPackProducts(),
    },
    billingHistory: {
      purchases: purchases.map((p) => ({
        id: p.id,
        productId: p.productId,
        productName: getProductById(p.productId)?.name ?? p.productId,
        productKind: p.productKind,
        amountPaise: p.amountPaise,
        currency: p.currency,
        status: p.status,
        provider: p.provider,
        providerRef: p.providerPaymentId ?? p.providerOrderId ?? p.providerSubscriptionId ?? null,
        createdAt: p.createdAt.toISOString(),
        grantedAt: p.grantedAt?.toISOString() ?? null,
      })),
      refunds: refunds.map((r) => ({
        id: r.id,
        purchaseOrderId: r.purchaseOrderId,
        kind: r.kind,
        amountPaise: r.amountPaise,
        status: r.status,
        reason: r.reason,
        createdAt: r.createdAt.toISOString(),
      })),
      recentLedger: recentLedger.map((l) => ({
        id: l.id,
        resourceType: l.resourceType,
        eventType: l.eventType,
        quantityDelta: l.quantityDelta,
        entitlementSource: l.entitlementSource,
        reason: l.reason,
        createdAt: l.createdAt.toISOString(),
      })),
    },
  };
}
