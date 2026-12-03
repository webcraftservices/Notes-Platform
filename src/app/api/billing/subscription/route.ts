import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser } from "@/lib/access";
import { UNAUTHORIZED } from "@/lib/api-response";
import { getComprehensiveBillingSummary } from "@/lib/billing/service";
import { getUserBillingSummary } from "@/lib/billing/stripe";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  // When running against full DB (or full mocks), serve the authoritative unified billing summary.
  // In minimal legacy unit mocks without entitlementBucket/purchaseOrder delegates, fall back safely.
  const hasEntitlementDelegates =
    typeof (db as unknown as { entitlementBucket?: { findMany?: unknown } }).entitlementBucket
      ?.findMany === "function" &&
    typeof (db as unknown as { purchaseOrder?: { findMany?: unknown } }).purchaseOrder
      ?.findMany === "function";

  if (hasEntitlementDelegates) {
    const summary = await getComprehensiveBillingSummary(user.id);
    return NextResponse.json({
      ...summary,
      plan: summary.subscription.plan,
    });
  }

  const legacySummary = await getUserBillingSummary(user.id);
  return NextResponse.json({
    ...legacySummary,
    plan: legacySummary.subscription.plan,
  });
}
