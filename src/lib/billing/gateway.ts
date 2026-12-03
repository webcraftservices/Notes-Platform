/**
 * Provider-Agnostic Payment Gateway Abstraction.
 *
 * Isolates checkout creation, signature verification, payment/subscription
 * status queries, plan changes, cancellations, refunds, and webhook parsing
 * behind a clean interface so Zenote's entitlement & ledger core never couples
 * to gateway-specific assumptions.
 */

import type { BillingInterval, BillingProductId, CanonicalPlanTier } from "@/lib/billing/catalog";

export type BillingProviderName = "razorpay" | "stripe";

export interface GatewayOrderResult {
  provider: BillingProviderName;
  providerOrderId: string;
  amountPaise: number;
  currency: string;
  checkoutPayload: {
    keyId: string;
    orderId: string;
    amountPaise: number;
    currency: string;
    name: string;
    description: string;
    prefillEmail?: string;
    notes: Record<string, string>;
  };
}

export interface GatewaySubscriptionResult {
  provider: BillingProviderName;
  providerSubscriptionId: string;
  providerCustomerId: string | null;
  gatewayPlanId: string;
  checkoutPayload: {
    keyId: string;
    subscriptionId: string;
    name: string;
    description: string;
    prefillEmail?: string;
    notes: Record<string, string>;
  };
}

export interface GatewayPaymentDetails {
  providerPaymentId: string;
  providerOrderId: string | null;
  providerSubscriptionId: string | null;
  providerInvoiceId: string | null;
  amountPaise: number;
  amountRefundedPaise: number;
  currency: string;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  method: string | null;
  errorDescription: string | null;
  rawMetadata: Record<string, unknown>;
}

export interface GatewaySubscriptionDetails {
  providerSubscriptionId: string;
  gatewayPlanId: string | null;
  providerCustomerId: string | null;
  status:
    | "created"
    | "authenticated"
    | "active"
    | "pending"
    | "halted"
    | "paused"
    | "cancelled"
    | "completed"
    | "expired";
  currentStart: Date | null;
  currentEnd: Date | null;
  endedAt: Date | null;
  paidCount: number;
  remainingCount: number;
  hasScheduledChanges: boolean;
  paymentMethod: string | null;
  rawMetadata: Record<string, unknown>;
}

export interface GatewayRefundResult {
  providerRefundId: string;
  providerPaymentId: string;
  amountPaise: number;
  currency: string;
  status: "pending" | "processed" | "failed";
}

export class BillingGatewayNotConfiguredError extends Error {
  readonly status = 503;
  readonly code = "BILLING_GATEWAY_NOT_CONFIGURED";
  constructor(
    message = "Payment gateway credentials are not configured in this environment."
  ) {
    super(message);
    this.name = "BillingGatewayNotConfiguredError";
  }
}

export class BillingGatewayApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    message: string,
    status: number = 502,
    code: string = "BILLING_GATEWAY_ERROR"
  ) {
    super(message);
    this.name = "BillingGatewayApiError";
    this.status = status;
    this.code = code;
  }
}

export class BillingSignatureError extends Error {
  readonly status = 400;
  readonly code = "INVALID_PAYMENT_SIGNATURE";
  constructor(message = "Payment or webhook signature verification failed.") {
    super(message);
    this.name = "BillingSignatureError";
  }
}

export interface PaymentGateway {
  readonly providerName: BillingProviderName;
  isConfigured(env?: NodeJS.ProcessEnv): boolean;
  getPublicKeyId(env?: NodeJS.ProcessEnv): string | null;
  resolveSubscriptionPlanId(
    tier: Exclude<CanonicalPlanTier, "FREE">,
    interval: BillingInterval,
    env?: NodeJS.ProcessEnv
  ): string | null;
  createOrder(input: {
    purchaseOrderId: string;
    userId: string;
    userEmail: string;
    productId: BillingProductId;
    productName: string;
    productDescription: string;
    amountPaise: number;
    currency: string;
  }): Promise<GatewayOrderResult>;
  createSubscription(input: {
    purchaseOrderId: string;
    userId: string;
    userEmail: string;
    tier: Exclude<CanonicalPlanTier, "FREE">;
    interval: BillingInterval;
    productId: BillingProductId;
    productName: string;
    productDescription: string;
  }): Promise<GatewaySubscriptionResult>;
  verifyOrderPaymentSignature(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean;
  verifySubscriptionPaymentSignature(input: {
    providerSubscriptionId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean;
  verifyWebhookSignature(rawBody: string, signatureHeader: string | null | undefined): void;
  fetchPayment(providerPaymentId: string): Promise<GatewayPaymentDetails>;
  fetchOrderPayments(providerOrderId: string): Promise<GatewayPaymentDetails[]>;
  fetchSubscription(providerSubscriptionId: string): Promise<GatewaySubscriptionDetails>;
  cancelSubscription(
    providerSubscriptionId: string,
    cancelAtPeriodEnd: boolean
  ): Promise<{ cancelled: boolean; status: string }>;
  updateSubscriptionPlan(input: {
    providerSubscriptionId: string;
    tier: Exclude<CanonicalPlanTier, "FREE">;
    interval: BillingInterval;
    scheduleAt: "now" | "cycle_end";
  }): Promise<{ updated: boolean; unsupportedReason?: string }>;
  issueRefund(input: {
    providerPaymentId: string;
    amountPaise?: number;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<GatewayRefundResult>;
}
