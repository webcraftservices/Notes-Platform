import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser } from "@/lib/access";
import { jsonError, UNAUTHORIZED, zodError } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import {
  BillingBusinessRuleError,
  PurchaseNotFoundError,
  verifyAndFulfillPurchase,
} from "@/lib/billing/service";
import {
  BillingGatewayApiError,
  BillingGatewayNotConfiguredError,
  BillingSignatureError,
} from "@/lib/billing/gateway";

const verifySchema = z.object({
  purchaseOrderId: z.string().min(1).max(64),
  razorpay_payment_id: z.string().min(1).max(128),
  razorpay_signature: z.string().min(1).max(256),
  razorpay_order_id: z.string().min(1).max(128).optional(),
  razorpay_subscription_id: z.string().min(1).max(128).optional(),
});

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const rl = await rateLimit(`billing-verify:${user.id}`, { limit: 20, windowSeconds: 60 });
  if (!rl.success) {
    return jsonError("Too many verification attempts. Please wait briefly.", 429, {
      code: "BILLING_RATE_LIMITED",
    });
  }

  const body = await req.json().catch(() => null);
  const parsed = verifySchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  try {
    const result = await verifyAndFulfillPurchase({
      userId: user.id,
      purchaseOrderId: parsed.data.purchaseOrderId,
      providerPaymentId: parsed.data.razorpay_payment_id,
      providerSignature: parsed.data.razorpay_signature,
      providerOrderId: parsed.data.razorpay_order_id,
      providerSubscriptionId: parsed.data.razorpay_subscription_id,
    });

    return NextResponse.json({
      status: result.status,
      purchaseOrderId: result.purchaseOrder.id,
      productId: result.purchaseOrder.productId,
      orderStatus: result.purchaseOrder.status,
    });
  } catch (err) {
    if (err instanceof PurchaseNotFoundError) {
      return jsonError(err.message, 404, { code: err.code });
    }
    if (err instanceof BillingSignatureError) {
      return jsonError(err.message, 400, { code: err.code });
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
