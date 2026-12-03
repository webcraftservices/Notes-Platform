import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser } from "@/lib/access";
import { jsonError, UNAUTHORIZED, zodError } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { BillingBusinessRuleError, cancelUserSubscription } from "@/lib/billing/service";
import { BillingGatewayApiError } from "@/lib/billing/gateway";

const cancelSchema = z
  .object({
    immediate: z.boolean().optional(),
  })
  .optional();

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const rl = await rateLimit(`billing-cancel:${user.id}`, { limit: 10, windowSeconds: 60 });
  if (!rl.success) {
    return jsonError("Too many requests. Please wait briefly.", 429, {
      code: "BILLING_RATE_LIMITED",
    });
  }

  const body = await req.json().catch(() => ({}));
  const parsed = cancelSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  try {
    const result = await cancelUserSubscription(user.id, {
      immediate: parsed.data?.immediate ?? false,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof BillingBusinessRuleError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof BillingGatewayApiError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
}
