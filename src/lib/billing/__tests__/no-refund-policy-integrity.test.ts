import { afterEach, describe, expect, it, vi } from "vitest";
import * as accessMod from "@/lib/access";
import { db } from "@/lib/db";
import * as refundPolicyMod from "@/lib/billing/refund-policy";
import * as serviceMod from "@/lib/billing/service";
import type { PaymentGateway } from "@/lib/billing/gateway";
import { validateBillingConfiguration } from "@/lib/config/production-validation";
import { POST as postAdminRefundRoute } from "@/app/api/admin/billing/refund/route";

describe("Source-Locked No-Refund Business Policy Integrity Audit (Unmocked)", () => {
  afterEach(() => {
    delete process.env.ZENOTE_BILLING_REFUNDS_ENABLED;
    vi.restoreAllMocks();
  });

  it("exports no mutable runtime policy object and locks BILLING_REFUNDS_ENABLED_BY_POLICY to false", () => {
    expect(refundPolicyMod.BILLING_REFUNDS_ENABLED_BY_POLICY).toBe(false);
    expect(serviceMod.BILLING_REFUNDS_ENABLED_BY_POLICY).toBe(false);
    expect(refundPolicyMod.areRefundsEnabledByPolicy()).toBe(false);
    expect(serviceMod.areRefundsEnabledByPolicy()).toBe(false);

    // Prove no mutable `billingPolicy` object is exported for runtime tampering.
    expect("billingPolicy" in refundPolicyMod).toBe(false);
    expect("billingPolicy" in serviceMod).toBe(false);
  });

  it("ignores environment overrides across refund policy checks, config validation, service, and admin endpoint without DB locks or gateway calls", async () => {
    let issueRefundCalls = 0;
    let isConfiguredCalls = 0;
    const trapGateway = {
      providerName: "razorpay",
      isConfigured: () => {
        isConfiguredCalls += 1;
        return true;
      },
      issueRefund: async () => {
        issueRefundCalls += 1;
        throw new Error("Gateway issueRefund must never be reached when refunds are locked disabled.");
      },
    } as unknown as PaymentGateway;

    const txSpy = vi.spyOn(db, "$transaction").mockImplementation(async () => {
      throw new Error("DB transaction must never be entered when refunds are disabled by policy.");
    });

    for (const overrideVal of ["true", "TRUE", "1", "yes", "on"]) {
      process.env.ZENOTE_BILLING_REFUNDS_ENABLED = overrideVal;

      expect(refundPolicyMod.areRefundsEnabledByPolicy()).toBe(false);
      expect(serviceMod.areRefundsEnabledByPolicy()).toBe(false);

      const validation = validateBillingConfiguration({
        NODE_ENV: "production",
        RAZORPAY_KEY_ID: "rzp_live_placeholder",
        RAZORPAY_KEY_SECRET: "secret_placeholder",
        RAZORPAY_WEBHOOK_SECRET: "wh_placeholder",
        RAZORPAY_PLAN_PLUS_MONTH: "plan_pm",
        RAZORPAY_PLAN_PLUS_YEAR: "plan_py",
        RAZORPAY_PLAN_PRO_MONTH: "plan_rm",
        RAZORPAY_PLAN_PRO_YEAR: "plan_ry",
        ZENOTE_BILLING_REFUNDS_ENABLED: overrideVal,
      });
      expect(validation.warnings).toContain(
        "ZENOTE_BILLING_REFUNDS_ENABLED env override is ignored: refunds remain source-locked disabled under current billing policy."
      );

      await expect(
        serviceMod.initiatePurchaseRefund(
          {
            purchaseOrderId: "po_policy_check",
            reason: "Attempted env override refund",
            initiatedBy: "admin_policy_check",
          },
          trapGateway
        )
      ).rejects.toMatchObject({
        name: "RefundsDisabledByPolicyError",
        status: 403,
        code: "REFUNDS_DISABLED_BY_POLICY",
      });
    }

    vi.spyOn(accessMod, "getSessionUser").mockResolvedValue({
      id: "admin_policy_check",
      email: "admin@zenote.test",
    } as never);
    vi.spyOn(accessMod, "requireBillingAdmin").mockResolvedValue({
      id: "admin_policy_check",
      platformRole: "BILLING_ADMIN",
    } as never);

    process.env.ZENOTE_BILLING_REFUNDS_ENABLED = "true";
    const routeRes = await postAdminRefundRoute(
      new Request("https://example.test/api/admin/billing/refund", {
        method: "POST",
        body: JSON.stringify({
          purchaseOrderId: "po_policy_check",
          reason: "Attempted admin route refund bypass",
        }),
      })
    );
    expect(routeRes.status).toBe(403);
    const routeBody = (await routeRes.json()) as { code?: string };
    expect(routeBody.code).toBe("REFUNDS_DISABLED_BY_POLICY");

    expect(txSpy).not.toHaveBeenCalled();
    expect(isConfiguredCalls).toBe(0);
    expect(issueRefundCalls).toBe(0);
  });
});
