import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser, NotAuthorizedError, requireBillingAdmin } from "@/lib/access";
import { FORBIDDEN, UNAUTHORIZED } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  try {
    await requireBillingAdmin(user.id);
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  const now = new Date();
  const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [
    subscriptions,
    recentPurchases,
    recentRefunds,
    activeReservations,
    expiredBucketsCount,
    inconsistentOrders,
    costAggregate24h,
    costEvents,
    controls,
    recentLedger,
  ] = await Promise.all([
    db.subscription.groupBy({
      by: ["plan", "status", "provider"],
      _count: { _all: true },
    }),
    db.purchaseOrder.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
      select: {
        id: true,
        userId: true,
        productId: true,
        productKind: true,
        amountPaise: true,
        currency: true,
        status: true,
        provider: true,
        providerOrderId: true,
        providerSubscriptionId: true,
        providerPaymentId: true,
        createdAt: true,
        grantedAt: true,
      },
    }),
    db.refundRecord.findMany({
      orderBy: { createdAt: "desc" },
      take: 25,
    }),
    db.quotaReservation.findMany({
      where: { status: "RESERVED" },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    db.entitlementBucket.count({
      where: { status: "EXPIRED" },
    }),
    db.purchaseOrder.findMany({
      where: {
        status: { in: ["RECONCILIATION_REQUIRED", "ENTITLEMENT_GRANT_PENDING", "DISPUTED", "CHARGEBACK"] },
      },
      orderBy: { updatedAt: "desc" },
      take: 25,
      select: {
        id: true,
        userId: true,
        productId: true,
        status: true,
        amountPaise: true,
        updatedAt: true,
      },
    }),
    db.providerCostEvent.aggregate({
      where: { createdAt: { gte: since24h } },
      _sum: {
        estimatedCostUsd: true,
        actualCostUsd: true,
        tokensInput: true,
        tokensOutput: true,
        audioSeconds: true,
      },
      _count: { _all: true },
    }),
    db.providerCostEvent.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
    db.billingSystemControl.findMany({
      orderBy: { key: "asc" },
    }),
    db.entitlementLedger.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
  ]);

  return NextResponse.json({
    generatedAt: now.toISOString(),
    subscriptionsSummary: subscriptions,
    recentPurchases,
    recentRefunds,
    activeReservations,
    expiredBucketsCount,
    inconsistentOrders,
    providerCost24h: {
      eventsCount: costAggregate24h._count._all,
      estimatedCostUsd: Number((costAggregate24h._sum.estimatedCostUsd ?? 0).toFixed(6)),
      verifiedActualCostUsd:
        typeof costAggregate24h._sum.actualCostUsd === "number"
          ? Number(costAggregate24h._sum.actualCostUsd.toFixed(6))
          : null,
      tokensInput: costAggregate24h._sum.tokensInput ?? 0,
      tokensOutput: costAggregate24h._sum.tokensOutput ?? 0,
      audioSeconds: costAggregate24h._sum.audioSeconds ?? 0,
    },
    recentProviderCosts: costEvents,
    controls,
    recentLedger,
  });
}
