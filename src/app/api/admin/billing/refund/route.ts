import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser, NotAuthorizedError, requireBillingAdmin } from "@/lib/access";
import { FORBIDDEN, jsonError, UNAUTHORIZED, zodError } from "@/lib/api-response";
import { areRefundsEnabledByPolicy } from "@/lib/billing/refund-policy";
import {
  BillingBusinessRuleError,
  initiatePurchaseRefund,
  PurchaseNotFoundError,
  RefundsDisabledByPolicyError,
} from "@/lib/billing/service";
import {
  BillingGatewayApiError,
  BillingGatewayNotConfiguredError,
} from "@/lib/billing/gateway";

const refundSchema = z.object({
  purchaseOrderId: z.string().min(1).max(64),
  amountPaise: z.number().int().positive().optional(),
  reason: z.string().min(3).max(500),
});

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  try {
    await requireBillingAdmin(user.id);
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  // Enforce current no-refund business policy fail-closed at route boundary
  if (!areRefundsEnabledByPolicy()) {
    const policyErr = new RefundsDisabledByPolicyError();
    return jsonError(policyErr.message, policyErr.status, { code: policyErr.code });
  }

  const body = await req.json().catch(() => null);
  const parsed = refundSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  try {
    const refund = await initiatePurchaseRefund({
      purchaseOrderId: parsed.data.purchaseOrderId,
      amountPaise: parsed.data.amountPaise,
      reason: parsed.data.reason,
      initiatedBy: user.id,
    });
    return NextResponse.json({ refund }, { status: 200 });
  } catch (err) {
    if (err instanceof PurchaseNotFoundError) {
      return jsonError(err.message, 404, { code: err.code });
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
