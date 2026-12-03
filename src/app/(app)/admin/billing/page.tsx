import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { NotAuthorizedError, requireBillingAdmin, requireUser } from "@/lib/access";
import { Topbar } from "@/components/shell/topbar";
import { Breadcrumbs } from "@/components/shell/breadcrumbs";
import { AdminBillingPanel, type AdminBillingSnapshot } from "@/components/admin/admin-billing-panel";

export const dynamic = "force-dynamic";

export default async function AdminBillingPage() {
  const user = await requireUser();
  try {
    await requireBillingAdmin(user.id);
  } catch (err) {
    if (err instanceof NotAuthorizedError) notFound();
    throw err;
  }

  const now = new Date();
  const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [
    subscriptionsSummary,
    recentPurchases,
    recentRefunds,
    activeReservations,
    expiredBucketsCount,
    inconsistentOrders,
    costAgg,
    controls,
  ] = await Promise.all([
    db.subscription.groupBy({ by: ["plan", "status", "provider"], _count: { _all: true } }),
    db.purchaseOrder.findMany({
      orderBy: { createdAt: "desc" },
      take: 25,
      select: {
        id: true,
        userId: true,
        productId: true,
        productKind: true,
        amountPaise: true,
        currency: true,
        status: true,
        provider: true,
        createdAt: true,
      },
    }),
    db.refundRecord.findMany({ orderBy: { createdAt: "desc" }, take: 20 }),
    db.quotaReservation.findMany({
      where: { status: "RESERVED" },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
    db.entitlementBucket.count({ where: { status: "EXPIRED" } }),
    db.purchaseOrder.findMany({
      where: {
        status: { in: ["RECONCILIATION_REQUIRED", "ENTITLEMENT_GRANT_PENDING", "DISPUTED", "CHARGEBACK"] },
      },
      take: 20,
      select: { id: true, userId: true, productId: true, status: true, amountPaise: true },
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
    db.billingSystemControl.findMany({ orderBy: { key: "asc" } }),
  ]);

  const initialData: AdminBillingSnapshot = {
    generatedAt: now.toISOString(),
    subscriptionsSummary: subscriptionsSummary.map((s) => ({
      plan: s.plan,
      status: s.status,
      provider: s.provider,
      _count: { _all: s._count._all },
    })),
    recentPurchases: recentPurchases.map((p) => ({
      ...p,
      createdAt: p.createdAt.toISOString(),
    })),
    recentRefunds: recentRefunds.map((r) => ({
      id: r.id,
      purchaseOrderId: r.purchaseOrderId,
      kind: r.kind,
      amountPaise: r.amountPaise,
      status: r.status,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
    activeReservations: activeReservations.map((res) => ({
      id: res.id,
      userId: res.userId,
      resourceType: res.resourceType,
      operationId: res.operationId,
      totalReserved: res.totalReserved,
      expiresAt: res.expiresAt.toISOString(),
    })),
    expiredBucketsCount,
    inconsistentOrders,
    providerCost24h: {
      eventsCount: costAgg._count._all,
      estimatedCostUsd: Number((costAgg._sum.estimatedCostUsd ?? 0).toFixed(6)),
      verifiedActualCostUsd:
        typeof costAgg._sum.actualCostUsd === "number"
          ? Number(costAgg._sum.actualCostUsd.toFixed(6))
          : null,
      tokensInput: costAgg._sum.tokensInput ?? 0,
      tokensOutput: costAgg._sum.tokensOutput ?? 0,
      audioSeconds: costAgg._sum.audioSeconds ?? 0,
    },
    controls: controls.map((c) => ({
      key: c.key,
      enabled: c.enabled,
      reason: c.reason,
      updatedAt: c.updatedAt.toISOString(),
    })),
  };

  return (
    <>
      <Topbar>
        <Breadcrumbs trail={[{ label: "Admin Billing" }]} />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8">
        <div className="mx-auto max-w-5xl space-y-6">
          <div>
            <h1 className="font-display text-xl font-semibold text-ink dark:text-white">
              Billing &amp; Cost Operations
            </h1>
            <p className="mt-1 text-sm text-ink-muted dark:text-white/50">
              Platform-wide subscriptions, purchases, refunds, provider spend, and emergency safeguards.
            </p>
          </div>
          <AdminBillingPanel initialData={initialData} />
        </div>
      </main>
    </>
  );
}
