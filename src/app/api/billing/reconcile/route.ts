import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/access";
import { jsonError, UNAUTHORIZED } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { reconcileUserBilling } from "@/lib/billing/service";

export async function POST() {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const rl = await rateLimit(`billing-reconcile:${user.id}`, { limit: 10, windowSeconds: 60 });
  if (!rl.success) {
    return jsonError("Too many reconciliation requests. Please wait briefly.", 429, {
      code: "BILLING_RATE_LIMITED",
    });
  }

  const result = await reconcileUserBilling(user.id);
  return NextResponse.json(result);
}
