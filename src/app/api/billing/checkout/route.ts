import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser } from "@/lib/access";
import { jsonError, UNAUTHORIZED, zodError } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import {
  BillingBusinessRuleError,
  createCheckoutSession,
} from "@/lib/billing/service";
import {
  BillingGatewayApiError,
  BillingGatewayNotConfiguredError,
} from "@/lib/billing/gateway";
import {
  assertCostProtectionClear,
  EmergencyControlActiveError,
} from "@/lib/billing/cost-protection";
import {
  InvalidBillingRedirectError,
  resolveSafeBillingRedirectUrl,
} from "@/lib/billing/redirect-origin";
import {
  createStripeCheckoutSession,
  PAID_PLAN_TIERS,
  StripeApiError,
  StripeNotConfiguredError,
  type PaidPlanTier,
} from "@/lib/billing/stripe";

const productCheckoutSchema = z.object({
  productId: z.string().min(1).max(64),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

const legacyStripeCheckoutSchema = z.object({
  plan: z.enum(["PLUS", "STUDENT", "PRO", "TEAM", "INSTITUTION"]),
  successUrl: z.string().min(1).optional(),
  cancelUrl: z.string().min(1).optional(),
});

const CHECKOUT_RATE_LIMIT = { limit: 15, windowSeconds: 60 };

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const { success: withinLimit } = await rateLimit(
    `billing-checkout:${user.id}`,
    CHECKOUT_RATE_LIMIT
  );
  if (!withinLimit) {
    return jsonError(
      "Too many checkout requests. Please wait a moment and try again.",
      429,
      { code: "BILLING_RATE_LIMITED" }
    );
  }

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return jsonError("Invalid checkout request payload.", 400);
  }

  // Primary Razorpay productId-based server-authoritative checkout
  if ("productId" in body) {
    const parsed = productCheckoutSchema.safeParse(body);
    if (!parsed.success) return zodError(parsed.error);

    try {
      await assertCostProtectionClear({
        userId: user.id,
        controlKey: "EMERGENCY_DISABLE_BILLING_CHECKOUT",
        operation: "billing_checkout",
      });

      const session = await createCheckoutSession({
        userId: user.id,
        userEmail: user.email ?? "",
        productId: parsed.data.productId,
        idempotencyKey: parsed.data.idempotencyKey,
      });
      return NextResponse.json(session, { status: 200 });
    } catch (err) {
      if (err instanceof EmergencyControlActiveError) {
        return jsonError(err.message, err.status, { code: err.code });
      }
      if (err instanceof BillingBusinessRuleError) {
        return jsonError(err.message, err.status, { code: err.code });
      }
      if (err instanceof BillingGatewayNotConfiguredError) {
        return jsonError(err.message, err.status, { code: err.code });
      }
      if (err instanceof BillingGatewayApiError) {
        return jsonError(err.message, err.status, { code: err.code });
      }
      throw err;
    }
  }

  // Legacy Stripe checkout path retained strictly for backward-compatible callers
  const parsedLegacy = legacyStripeCheckoutSchema.safeParse(body);
  if (!parsedLegacy.success) return zodError(parsedLegacy.error);

  const plan = parsedLegacy.data.plan as PaidPlanTier;
  if (!PAID_PLAN_TIERS.includes(plan)) {
    return jsonError("Unsupported subscription plan tier.", 400);
  }

  let successUrl: string;
  let cancelUrl: string;
  try {
    successUrl = resolveSafeBillingRedirectUrl(
      parsedLegacy.data.successUrl,
      req.url,
      "/settings?billing=success"
    );
    cancelUrl = resolveSafeBillingRedirectUrl(
      parsedLegacy.data.cancelUrl,
      req.url,
      "/settings?billing=cancelled"
    );
  } catch (err) {
    if (err instanceof InvalidBillingRedirectError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    throw err;
  }

  try {
    const session = await createStripeCheckoutSession({
      userId: user.id,
      userEmail: user.email ?? "",
      plan,
      successUrl,
      cancelUrl,
    });
    return NextResponse.json(session, { status: 200 });
  } catch (err) {
    if (err instanceof StripeNotConfiguredError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof StripeApiError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
}
