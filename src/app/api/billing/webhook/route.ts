import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { processRazorpayWebhookEvent } from "@/lib/billing/service";
import {
  BillingGatewayNotConfiguredError,
  BillingSignatureError,
} from "@/lib/billing/gateway";
import {
  processStripeWebhookEvent,
  StripeNotConfiguredError,
  StripeSignatureVerificationError,
} from "@/lib/billing/stripe";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const razorpaySig = req.headers.get("x-razorpay-signature");
  const razorpayEventId = req.headers.get("x-razorpay-event-id");
  const stripeSig = req.headers.get("stripe-signature");

  const rawBody = await req.text().catch(() => "");
  if (!rawBody) {
    return jsonError("Missing webhook payload body.", 400, {
      code: "EMPTY_WEBHOOK_BODY",
    });
  }

  // Route to Razorpay if X-Razorpay-Signature is present (or default gateway when Stripe header absent)
  if (razorpaySig || !stripeSig) {
    try {
      const result = await processRazorpayWebhookEvent(rawBody, razorpaySig, razorpayEventId);
      return NextResponse.json({ ok: true, provider: "razorpay", ...result }, { status: 200 });
    } catch (err) {
      if (err instanceof BillingSignatureError) {
        return jsonError(err.message, err.status, { code: err.code });
      }
      if (err instanceof BillingGatewayNotConfiguredError) {
        return jsonError(err.message, err.status, { code: err.code });
      }
      return jsonError("Failed to process Razorpay webhook event.", 500, {
        code: "WEBHOOK_PROCESSING_FAILED",
      });
    }
  }

  // Legacy Stripe webhook handler
  try {
    const result = await processStripeWebhookEvent(rawBody, stripeSig);
    return NextResponse.json({ ok: true, provider: "stripe", ...result }, { status: 200 });
  } catch (err) {
    if (err instanceof StripeSignatureVerificationError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof StripeNotConfiguredError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    return jsonError("Failed to process Stripe webhook event.", 500, {
      code: "WEBHOOK_PROCESSING_FAILED",
    });
  }
}
