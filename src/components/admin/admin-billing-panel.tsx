"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ShieldAlert, DollarSign, AlertTriangle, Activity, Power } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface AdminBillingSnapshot {
  generatedAt: string;
  subscriptionsSummary: Array<{
    plan: string;
    status: string;
    provider: string;
    _count: { _all: number };
  }>;
  recentPurchases: Array<{
    id: string;
    userId: string;
    productId: string;
    productKind: string;
    amountPaise: number;
    currency: string;
    status: string;
    provider: string;
    createdAt: string;
  }>;
  recentRefunds: Array<{
    id: string;
    purchaseOrderId: string | null;
    kind: string;
    amountPaise: number;
    status: string;
    reason: string | null;
    createdAt: string;
  }>;
  activeReservations: Array<{
    id: string;
    userId: string;
    resourceType: string;
    operationId: string;
    totalReserved: number;
    expiresAt: string;
  }>;
  expiredBucketsCount: number;
  inconsistentOrders: Array<{
    id: string;
    userId: string;
    productId: string;
    status: string;
    amountPaise: number;
  }>;
  providerCost24h: {
    eventsCount: number;
    estimatedCostUsd: number;
    verifiedActualCostUsd: number | null;
    tokensInput: number;
    tokensOutput: number;
    audioSeconds: number;
  };
  controls: Array<{
    key: string;
    enabled: boolean;
    reason: string | null;
    updatedAt: string;
  }>;
}

const CONTROL_KEYS = [
  "EMERGENCY_DISABLE_AI",
  "EMERGENCY_DISABLE_TRANSCRIPTION",
  "EMERGENCY_DISABLE_UPLOADS",
  "EMERGENCY_DISABLE_BILLING_CHECKOUT",
] as const;

export function AdminBillingPanel({ initialData }: { initialData: AdminBillingSnapshot }) {
  const [data, setData] = useState<AdminBillingSnapshot>(initialData);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  async function refresh() {
    const res = await fetch("/api/admin/billing");
    if (res.ok) {
      setData((await res.json()) as AdminBillingSnapshot);
    }
  }

  async function toggleControl(key: (typeof CONTROL_KEYS)[number], currentEnabled: boolean) {
    setBusyKey(key);
    try {
      const res = await fetch("/api/admin/billing/controls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key,
          enabled: !currentEnabled,
          reason: !currentEnabled
            ? "Emergency operational safeguard enabled by billing admin"
            : "Emergency safeguard cleared by billing admin",
        }),
      });
      if (!res.ok) {
        toast.error("Failed to update emergency control.");
        return;
      }
      toast.success(`${key} ${!currentEnabled ? "ENABLED" : "DISABLED"}.`);
      await refresh();
    } finally {
      setBusyKey(null);
    }
  }

  const controlMap = new Map(data.controls.map((c) => [c.key, c]));

  return (
    <div className="space-y-8">
      {/* Provider Costs & Reservations KPIs */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="card p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-ink-muted dark:text-white/60">
            <DollarSign className="h-3.5 w-3.5" />
            <span>24h Estimated Provider Cost</span>
          </div>
          <p className="font-mono text-xl font-semibold">
            ${data.providerCost24h.estimatedCostUsd.toFixed(4)}
          </p>
          <p className="text-[11px] text-ink-faint dark:text-white/40">
            {data.providerCost24h.eventsCount} calls ·{" "}
            {data.providerCost24h.verifiedActualCostUsd !== null
              ? `Verified: $${data.providerCost24h.verifiedActualCostUsd.toFixed(4)}`
              : "Estimated unit rates (actual provider invoice unverified)"}
          </p>
        </div>

        <div className="card p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-ink-muted dark:text-white/60">
            <Activity className="h-3.5 w-3.5" />
            <span>Active Reservations</span>
          </div>
          <p className="font-mono text-xl font-semibold">{data.activeReservations.length}</p>
          <p className="text-[11px] text-ink-faint dark:text-white/40">
            Expired buckets archived: {data.expiredBucketsCount}
          </p>
        </div>

        <div className="card p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-ink-muted dark:text-white/60">
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>Inconsistent / Disputed Orders</span>
          </div>
          <p className="font-mono text-xl font-semibold">{data.inconsistentOrders.length}</p>
          <p className="text-[11px] text-ink-faint dark:text-white/40">
            Pending reconciliation or chargeback
          </p>
        </div>

        <div className="card p-4 space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-ink-muted dark:text-white/60">
            <ShieldAlert className="h-3.5 w-3.5" />
            <span>Active Subscriptions</span>
          </div>
          <p className="font-mono text-xl font-semibold">
            {data.subscriptionsSummary.reduce((acc, s) => acc + s._count._all, 0)}
          </p>
          <p className="text-[11px] text-ink-faint dark:text-white/40">
            Across {data.subscriptionsSummary.length} status/plan groups
          </p>
        </div>
      </div>

      {/* Emergency Circuit Breakers */}
      <section className="card p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Power className="h-4 w-4 text-signal-danger" />
          <h2 className="font-display text-sm font-semibold">
            Emergency Cost &amp; Operational Controls
          </h2>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {CONTROL_KEYS.map((key) => {
            const state = controlMap.get(key);
            const enabled = Boolean(state?.enabled);
            return (
              <div
                key={key}
                className="flex items-center justify-between rounded-lg border border-line/70 px-3 py-2.5 text-xs dark:border-line-dark/70"
              >
                <div>
                  <p className="font-mono font-medium">{key}</p>
                  <p className="text-[11px] text-ink-faint dark:text-white/40">
                    {enabled ? `ACTIVE (${state?.reason ?? "restricted"})` : "Normal operation"}
                  </p>
                </div>
                <Button
                  variant={enabled ? "danger" : "secondary"}
                  size="sm"
                  loading={busyKey === key}
                  onClick={() => toggleControl(key, enabled)}
                >
                  {enabled ? "Disable Guard" : "Enable Guard"}
                </Button>
              </div>
            );
          })}
        </div>
      </section>

      {/* Recent Purchases & Refunds */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="card p-5 space-y-3">
          <h2 className="font-display text-sm font-semibold">Recent Purchases</h2>
          <div className="space-y-1.5 text-xs">
            {data.recentPurchases.length === 0 ? (
              <p className="text-ink-faint dark:text-white/40">No purchase orders.</p>
            ) : (
              data.recentPurchases.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded border border-line/50 px-2.5 py-1.5 dark:border-line-dark/50"
                >
                  <span className="font-mono truncate max-w-[55%]">
                    {p.productId} ({p.provider})
                  </span>
                  <span className="font-mono">
                    ₹{(p.amountPaise / 100).toLocaleString("en-IN")} · {p.status}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="card p-5 space-y-3">
          <div>
            <h2 className="font-display text-sm font-semibold">
              Disputes &amp; Historical Refund Ledger (Read-Only)
            </h2>
            <p className="mt-0.5 text-[11px] text-ink-faint dark:text-white/40">
              Application-initiated refunds are disabled under current billing policy. Only
              gateway-originated disputes or historical records appear here.
            </p>
          </div>
          <div className="space-y-1.5 text-xs">
            {data.recentRefunds.length === 0 ? (
              <p className="text-ink-faint dark:text-white/40">
                No disputes or historical refund records.
              </p>
            ) : (
              data.recentRefunds.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center justify-between rounded border border-line/50 px-2.5 py-1.5 dark:border-line-dark/50"
                >
                  <span>
                    {r.kind} · {r.reason ?? "N/A"}
                  </span>
                  <span className="font-mono">
                    ₹{(r.amountPaise / 100).toLocaleString("en-IN")} · {r.status}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
