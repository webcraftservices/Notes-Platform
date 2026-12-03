/**
 * Razorpay Payment Gateway Implementation for Zenote (India-First Billing).
 *
 * Implements Razorpay's official REST v1 APIs:
 * - Orders API (`POST /v1/orders`, `GET /v1/orders/:id/payments`)
 * - Subscriptions API (`POST /v1/subscriptions`, `GET /v1/subscriptions/:id`,
 *   `PATCH /v1/subscriptions/:id`, `POST /v1/subscriptions/:id/cancel`)
 * - Payments & Refunds API (`GET /v1/payments/:id`, `POST /v1/payments/:id/refund`)
 * - Constant-time HMAC-SHA256 verification:
 *   - Orders: `HMAC_SHA256(order_id + "|" + payment_id, key_secret)`
 *   - Subscriptions: `HMAC_SHA256(payment_id + "|" + subscription_id, key_secret)`
 *   - Webhooks: `HMAC_SHA256(raw_body, webhook_secret)` vs `X-Razorpay-Signature`
 *
 * Verified India/Razorpay constraint:
 * - Razorpay `PATCH /v1/subscriptions/:id` does NOT support UPI Autopay subscriptions
 *   (`BAD_REQUEST_ERROR: "subscriptions cannot be updated when payment mode is UPI"`).
 *   `updateSubscriptionPlan` detects this cleanly and returns
 *   `{ updated: false, unsupportedReason: "RAZORPAY_UPI_PLAN_UPDATE_UNSUPPORTED" }`.
 */

import crypto from "crypto";
import { fetchWithTimeout } from "@/lib/fetch-timeout";
import type { BillingInterval, BillingProductId, CanonicalPlanTier } from "@/lib/billing/catalog";
import {
  BillingGatewayApiError,
  BillingGatewayNotConfiguredError,
  BillingSignatureError,
  type GatewayOrderResult,
  type GatewayPaymentDetails,
  type GatewayRefundResult,
  type GatewaySubscriptionDetails,
  type GatewaySubscriptionResult,
  type PaymentGateway,
} from "@/lib/billing/gateway";

const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";
const RAZORPAY_TIMEOUT_MS = 15_000;

export function computeRazorpayOrderSignature(
  orderId: string,
  paymentId: string,
  keySecret: string
): string {
  return crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`, "utf8")
    .digest("hex");
}

export function computeRazorpaySubscriptionSignature(
  paymentId: string,
  subscriptionId: string,
  keySecret: string
): string {
  return crypto
    .createHmac("sha256", keySecret)
    .update(`${paymentId}|${subscriptionId}`, "utf8")
    .digest("hex");
}

export function computeRazorpayWebhookSignature(
  rawBody: string,
  webhookSecret: string
): string {
  return crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBody, "utf8")
    .digest("hex");
}

function timingSafeHexEqual(expectedHex: string, candidate: string): boolean {
  if (!expectedHex || !candidate) return false;
  const a = Buffer.from(expectedHex.trim().toLowerCase(), "utf8");
  const b = Buffer.from(candidate.trim().toLowerCase(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export class RazorpayPaymentGateway implements PaymentGateway {
  readonly providerName = "razorpay" as const;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  private getKeyId(): string | null {
    return this.env.RAZORPAY_KEY_ID?.trim() || null;
  }

  private getKeySecret(): string | null {
    return this.env.RAZORPAY_KEY_SECRET?.trim() || null;
  }

  private getWebhookSecret(): string | null {
    return this.env.RAZORPAY_WEBHOOK_SECRET?.trim() || null;
  }

  isConfigured(env: NodeJS.ProcessEnv = this.env): boolean {
    return Boolean(env.RAZORPAY_KEY_ID?.trim() && env.RAZORPAY_KEY_SECRET?.trim());
  }

  getPublicKeyId(env: NodeJS.ProcessEnv = this.env): string | null {
    return env.RAZORPAY_KEY_ID?.trim() || null;
  }

  resolveSubscriptionPlanId(
    tier: Exclude<CanonicalPlanTier, "FREE">,
    interval: BillingInterval,
    env: NodeJS.ProcessEnv = this.env
  ): string | null {
    const suffix = interval === "year" ? "ANNUAL" : "MONTHLY";
    const key = `RAZORPAY_PLAN_ID_${tier}_${suffix}`;
    return env[key]?.trim() || null;
  }

  private authHeader(): string {
    const keyId = this.getKeyId();
    const keySecret = this.getKeySecret();
    if (!keyId || !keySecret) {
      throw new BillingGatewayNotConfiguredError(
        "Razorpay billing is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET."
      );
    }
    return `Basic ${Buffer.from(`${keyId}:${keySecret}`, "utf8").toString("base64")}`;
  }

  private async requestJson<T>(
    path: string,
    options: { method: "GET" | "POST" | "PATCH"; body?: Record<string, unknown> }
  ): Promise<T> {
    const auth = this.authHeader();
    const res = await fetchWithTimeout(
      `${RAZORPAY_API_BASE}${path}`,
      {
        method: options.method,
        headers: {
          Authorization: auth,
          "Content-Type": "application/json",
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      },
      { timeoutMs: RAZORPAY_TIMEOUT_MS, label: `Razorpay ${options.method} ${path}` }
    );

    const payload = (await res.json().catch(() => null)) as
      | (T & { error?: { code?: string; description?: string; reason?: string } })
      | null;

    if (!res.ok || !payload) {
      const desc =
        payload?.error?.description ||
        `Razorpay API request failed with status ${res.status}.`;
      const code = payload?.error?.code || "RAZORPAY_API_ERROR";
      throw new BillingGatewayApiError(
        desc,
        res.status >= 400 && res.status < 600 ? res.status : 502,
        code
      );
    }

    return payload;
  }

  async createOrder(input: {
    purchaseOrderId: string;
    userId: string;
    userEmail: string;
    productId: BillingProductId;
    productName: string;
    productDescription: string;
    amountPaise: number;
    currency: string;
  }): Promise<GatewayOrderResult> {
    const keyId = this.getKeyId();
    if (!keyId || !this.getKeySecret()) {
      throw new BillingGatewayNotConfiguredError();
    }

    const notes: Record<string, string> = {
      userId: input.userId,
      productId: input.productId,
      purchaseOrderId: input.purchaseOrderId,
    };

    const order = await this.requestJson<{
      id: string;
      amount: number;
      currency: string;
    }>("/orders", {
      method: "POST",
      body: {
        amount: input.amountPaise,
        currency: input.currency,
        receipt: input.purchaseOrderId.slice(0, 40),
        notes,
      },
    });

    return {
      provider: "razorpay",
      providerOrderId: order.id,
      amountPaise: order.amount ?? input.amountPaise,
      currency: order.currency ?? input.currency,
      checkoutPayload: {
        keyId,
        orderId: order.id,
        amountPaise: order.amount ?? input.amountPaise,
        currency: order.currency ?? input.currency,
        name: input.productName,
        description: input.productDescription,
        prefillEmail: input.userEmail || undefined,
        notes,
      },
    };
  }

  async createSubscription(input: {
    purchaseOrderId: string;
    userId: string;
    userEmail: string;
    tier: Exclude<CanonicalPlanTier, "FREE">;
    interval: BillingInterval;
    productId: BillingProductId;
    productName: string;
    productDescription: string;
  }): Promise<GatewaySubscriptionResult> {
    const keyId = this.getKeyId();
    if (!keyId || !this.getKeySecret()) {
      throw new BillingGatewayNotConfiguredError();
    }

    const planId = this.resolveSubscriptionPlanId(input.tier, input.interval);
    if (!planId) {
      const suffix = input.interval === "year" ? "ANNUAL" : "MONTHLY";
      throw new BillingGatewayNotConfiguredError(
        `Razorpay plan ID (RAZORPAY_PLAN_ID_${input.tier}_${suffix}) is not configured.`
      );
    }

    const notes: Record<string, string> = {
      userId: input.userId,
      productId: input.productId,
      purchaseOrderId: input.purchaseOrderId,
      planTier: input.tier,
      billingInterval: input.interval,
    };

    const sub = await this.requestJson<{
      id: string;
      customer_id?: string | null;
      plan_id?: string;
    }>("/subscriptions", {
      method: "POST",
      body: {
        plan_id: planId,
        total_count: input.interval === "year" ? 10 : 120,
        quantity: 1,
        customer_notify: 1,
        notes,
      },
    });

    return {
      provider: "razorpay",
      providerSubscriptionId: sub.id,
      providerCustomerId: sub.customer_id ?? null,
      gatewayPlanId: sub.plan_id ?? planId,
      checkoutPayload: {
        keyId,
        subscriptionId: sub.id,
        name: input.productName,
        description: input.productDescription,
        prefillEmail: input.userEmail || undefined,
        notes,
      },
    };
  }

  verifyOrderPaymentSignature(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean {
    const keySecret = this.getKeySecret();
    if (!keySecret) {
      throw new BillingGatewayNotConfiguredError();
    }
    const expected = computeRazorpayOrderSignature(
      input.providerOrderId,
      input.providerPaymentId,
      keySecret
    );
    return timingSafeHexEqual(expected, input.signature);
  }

  verifySubscriptionPaymentSignature(input: {
    providerSubscriptionId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean {
    const keySecret = this.getKeySecret();
    if (!keySecret) {
      throw new BillingGatewayNotConfiguredError();
    }
    const expected = computeRazorpaySubscriptionSignature(
      input.providerPaymentId,
      input.providerSubscriptionId,
      keySecret
    );
    return timingSafeHexEqual(expected, input.signature);
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string | null | undefined): void {
    const secret = this.getWebhookSecret();
    if (!secret) {
      throw new BillingGatewayNotConfiguredError(
        "RAZORPAY_WEBHOOK_SECRET is not configured in this environment."
      );
    }
    if (!signatureHeader || !signatureHeader.trim()) {
      throw new BillingSignatureError("Missing X-Razorpay-Signature header.");
    }
    const expected = computeRazorpayWebhookSignature(rawBody, secret);
    if (!timingSafeHexEqual(expected, signatureHeader)) {
      throw new BillingSignatureError("Invalid Razorpay webhook signature.");
    }
  }

  private mapPaymentEntity(p: Record<string, unknown>): GatewayPaymentDetails {
    const rawStatus = String(p.status ?? "created").toLowerCase();
    const status: GatewayPaymentDetails["status"] =
      rawStatus === "captured"
        ? "captured"
        : rawStatus === "authorized"
          ? "authorized"
          : rawStatus === "refunded"
            ? "refunded"
            : rawStatus === "failed"
              ? "failed"
              : "created";

    return {
      providerPaymentId: String(p.id ?? ""),
      providerOrderId: typeof p.order_id === "string" ? p.order_id : null,
      providerSubscriptionId: typeof p.subscription_id === "string" ? p.subscription_id : null,
      providerInvoiceId: typeof p.invoice_id === "string" ? p.invoice_id : null,
      amountPaise: typeof p.amount === "number" ? p.amount : 0,
      amountRefundedPaise: typeof p.amount_refunded === "number" ? p.amount_refunded : 0,
      currency: typeof p.currency === "string" ? p.currency : "INR",
      status,
      method: typeof p.method === "string" ? p.method : null,
      errorDescription: typeof p.error_description === "string" ? p.error_description : null,
      rawMetadata: {
        status: rawStatus,
        method: p.method ?? null,
        international: p.international ?? null,
      },
    };
  }

  async fetchPayment(providerPaymentId: string): Promise<GatewayPaymentDetails> {
    const p = await this.requestJson<Record<string, unknown>>(
      `/payments/${encodeURIComponent(providerPaymentId)}`,
      { method: "GET" }
    );
    return this.mapPaymentEntity(p);
  }

  async fetchOrderPayments(providerOrderId: string): Promise<GatewayPaymentDetails[]> {
    const data = await this.requestJson<{ items?: Array<Record<string, unknown>> }>(
      `/orders/${encodeURIComponent(providerOrderId)}/payments`,
      { method: "GET" }
    );
    return (data.items ?? []).map((p) => this.mapPaymentEntity(p));
  }

  async fetchSubscription(providerSubscriptionId: string): Promise<GatewaySubscriptionDetails> {
    const sub = await this.requestJson<Record<string, unknown>>(
      `/subscriptions/${encodeURIComponent(providerSubscriptionId)}`,
      { method: "GET" }
    );
    const rawStatus = String(sub.status ?? "created").toLowerCase();
    const validStatuses = new Set([
      "created",
      "authenticated",
      "active",
      "pending",
      "halted",
      "paused",
      "cancelled",
      "completed",
      "expired",
    ]);

    return {
      providerSubscriptionId: String(sub.id ?? providerSubscriptionId),
      gatewayPlanId: typeof sub.plan_id === "string" ? sub.plan_id : null,
      providerCustomerId: typeof sub.customer_id === "string" ? sub.customer_id : null,
      status: (validStatuses.has(rawStatus)
        ? rawStatus
        : "pending") as GatewaySubscriptionDetails["status"],
      currentStart:
        typeof sub.current_start === "number" ? new Date(sub.current_start * 1000) : null,
      currentEnd: typeof sub.current_end === "number" ? new Date(sub.current_end * 1000) : null,
      endedAt: typeof sub.ended_at === "number" ? new Date(sub.ended_at * 1000) : null,
      paidCount: typeof sub.paid_count === "number" ? sub.paid_count : 0,
      remainingCount: typeof sub.remaining_count === "number" ? sub.remaining_count : 0,
      hasScheduledChanges: Boolean(sub.has_scheduled_changes),
      paymentMethod: typeof sub.payment_method === "string" ? sub.payment_method : null,
      rawMetadata: {
        status: rawStatus,
        short_url: sub.short_url ?? null,
      },
    };
  }

  async cancelSubscription(
    providerSubscriptionId: string,
    cancelAtPeriodEnd: boolean
  ): Promise<{ cancelled: boolean; status: string }> {
    const res = await this.requestJson<{ status?: string }>(
      `/subscriptions/${encodeURIComponent(providerSubscriptionId)}/cancel`,
      {
        method: "POST",
        body: {
          cancel_at_cycle_end: cancelAtPeriodEnd ? 1 : 0,
        },
      }
    );
    return {
      cancelled: true,
      status: res.status ?? (cancelAtPeriodEnd ? "active" : "cancelled"),
    };
  }

  async updateSubscriptionPlan(input: {
    providerSubscriptionId: string;
    tier: Exclude<CanonicalPlanTier, "FREE">;
    interval: BillingInterval;
    scheduleAt: "now" | "cycle_end";
  }): Promise<{ updated: boolean; unsupportedReason?: string }> {
    const planId = this.resolveSubscriptionPlanId(input.tier, input.interval);
    if (!planId) {
      return { updated: false, unsupportedReason: "RAZORPAY_TARGET_PLAN_UNCONFIGURED" };
    }
    try {
      await this.requestJson(
        `/subscriptions/${encodeURIComponent(input.providerSubscriptionId)}`,
        {
          method: "PATCH",
          body: {
            plan_id: planId,
            schedule_change_at: input.scheduleAt,
          },
        }
      );
      return { updated: true };
    } catch (err) {
      if (
        err instanceof BillingGatewayApiError &&
        /upi/i.test(err.message)
      ) {
        return {
          updated: false,
          unsupportedReason: "RAZORPAY_UPI_PLAN_UPDATE_UNSUPPORTED",
        };
      }
      throw err;
    }
  }

  async issueRefund(input: {
    providerPaymentId: string;
    amountPaise?: number;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<GatewayRefundResult> {
    const refund = await this.requestJson<{
      id: string;
      payment_id?: string;
      amount?: number;
      currency?: string;
      status?: string;
    }>(`/payments/${encodeURIComponent(input.providerPaymentId)}/refund`, {
      method: "POST",
      body: {
        ...(typeof input.amountPaise === "number" ? { amount: input.amountPaise } : {}),
        speed: "normal",
        receipt: input.receipt.slice(0, 40),
        ...(input.notes ? { notes: input.notes } : {}),
      },
    });

    const rawStatus = String(refund.status ?? "pending").toLowerCase();
    return {
      providerRefundId: refund.id,
      providerPaymentId: refund.payment_id ?? input.providerPaymentId,
      amountPaise: refund.amount ?? input.amountPaise ?? 0,
      currency: refund.currency ?? "INR",
      status:
        rawStatus === "processed"
          ? "processed"
          : rawStatus === "failed"
            ? "failed"
            : "pending",
    };
  }
}
