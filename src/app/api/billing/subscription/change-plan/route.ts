import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser } from "@/lib/access";
import { jsonError, UNAUTHORIZED, zodError } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { BillingBusinessRuleError, changeUserSubscriptionPlan } from "@/lib/billing/service";
import {
  BillingGatewayApiError,
  BillingGatewayNotConfiguredError,
} from "@/lib/billing/gateway";

const changePlanSchema = z.object({
  targetTier: z.enum(["FREE", "PLUS", "PRO"]),
  targetInterval: z.enum(["month", "year"]).optional(),
});

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const rl = await rateLimit(`billing-change-plan:${user.id}`, { limit: 10, windowSeconds: 60 });
  if (!rl.success) {
    return jsonError("Too many plan change requests. Please wait briefly.", 429, {
      code: "BILLING_RATE_LIMITED",
    });
  }

  const body = await req.json().catch(() => null);
  const parsed = changePlanSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  try {
    const result = await changeUserSubscriptionPlan({
      userId: user.id,
      userEmail: user.email ?? "",
      targetTier: parsed.data.targetTier,
      targetInterval: parsed.data.targetInterval,
    });
    return NextResponse.json(result);
  } catch (err) {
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
