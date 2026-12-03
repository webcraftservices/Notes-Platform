"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  CreditCard,
  ExternalLink,
  Sparkles,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Mic,
  RefreshCw,
  ArrowUpRight,
  Receipt,
  Layers,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { UserBillingSummary } from "@/lib/billing/stripe";
import type { ComprehensiveBillingSummary } from "@/lib/billing/service";
import { startRazorpayProductCheckout } from "@/lib/billing/checkout-client";

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(1)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function formatInr(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN")}`;
}

function isComprehensiveSummary(
  s: ComprehensiveBillingSummary | UserBillingSummary
): s is ComprehensiveBillingSummary {
  return "entitlements" in s && "catalog" in s;
}

export function BillingPanel({
  initialSummary,
}: {
  initialSummary: ComprehensiveBillingSummary | UserBillingSummary;
}) {
  if (!isComprehensiveSummary(initialSummary)) {
    return <LegacyStripeBillingPanel initialSummary={initialSummary} />;
  }
  return <ComprehensiveBillingDashboard initialSummary={initialSummary} />;
}

function ComprehensiveBillingDashboard({
  initialSummary,
}: {
  initialSummary: ComprehensiveBillingSummary;
}) {
  const router = useRouter();
  const [summary, setSummary] = useState<ComprehensiveBillingSummary>(initialSummary);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeHistoryTab, setActiveHistoryTab] = useState<"purchases" | "refunds" | "ledger">(
    "purchases"
  );
  const [billingInterval, setBillingInterval] = useState<"month" | "year">(
    initialSummary.subscription.billingInterval === "year" ? "year" : "month"
  );

  const { subscription, limits, entitlements, storage, structuralCounts, catalog, billingHistory } =
    summary;

  async function refreshSummary() {
    const res = await fetch("/api/billing/overview");
    if (res.ok) {
      const next = (await res.json()) as ComprehensiveBillingSummary;
      setSummary(next);
    }
    router.refresh();
  }

  async function handleCheckout(productId: string) {
    setBusyAction(`checkout:${productId}`);
    try {
      await startRazorpayProductCheckout({
        productId,
        onSuccess: () => {
          void refreshSummary();
        },
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCancelSubscription() {
    setBusyAction("cancel");
    try {
      const res = await fetch("/api/billing/subscription/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ immediate: false }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? "Unable to cancel subscription.");
        return;
      }
      toast.success(
        "Subscription scheduled to cancel at end of paid period. Your purchased packs remain preserved."
      );
      await refreshSummary();
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePlanChange(targetTier: "FREE" | "PLUS" | "PRO") {
    setBusyAction(`change:${targetTier}`);
    try {
      const res = await fetch("/api/billing/subscription/change-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetTier, targetInterval: billingInterval }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? "Unable to change plan.");
        return;
      }
      if (data.action === "scheduled_downgrade") {
        toast.success(`Plan change to ${targetTier} scheduled for end of current billing period.`);
        await refreshSummary();
      } else if (data.action === "upgraded_in_place") {
        toast.success(`Upgraded to ${targetTier}!`);
        await refreshSummary();
      } else if (data.action === "checkout_required" && data.checkout?.productId) {
        await startRazorpayProductCheckout({
          productId: data.checkout.productId,
          onSuccess: () => void refreshSummary(),
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReconcile() {
    setBusyAction("reconcile");
    try {
      const res = await fetch("/api/billing/reconcile", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? "Reconciliation failed.");
        return;
      }
      toast.success(
        `Billing synced (${data.healedOrders ?? 0} order(s) updated).`
      );
      await refreshSummary();
    } finally {
      setBusyAction(null);
    }
  }

  const statusBadgeColor =
    subscription.status === "ACTIVE" || subscription.status === "TRIALING"
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : subscription.status === "PAST_DUE"
        ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
        : "bg-zinc-500/10 text-ink-muted dark:text-white/60";

  const resOrder = [
    { key: "AI_NOTE", label: "AI Note Generations", unit: "" },
    { key: "AI_TUTOR", label: "AI Tutor Messages", unit: "" },
    { key: "AI_QUIZ", label: "AI Quizzes", unit: "" },
    { key: "FLASHCARD_BATCH", label: "Flashcard Batches", unit: "" },
    { key: "MATERIAL_UPLOAD", label: "Materials / Uploads", unit: "" },
    { key: "TRANSCRIPTION_SECONDS", label: "Transcription", unit: "min" },
    { key: "AI_MATERIAL_QA", label: "AI Material Q&A", unit: "" },
    { key: "SEMANTIC_SEARCH", label: "Semantic Search", unit: "" },
  ] as const;

  return (
    <section id="billing" className="card p-5 sm:p-6 space-y-6" data-testid="billing-panel">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <CreditCard className="h-4 w-4 text-ink-muted dark:text-white/60" />
            <h2 className="font-display text-base font-semibold text-ink dark:text-white">
              Plan &amp; Billing
            </h2>
          </div>
          <p className="mt-1 text-xs text-ink-muted dark:text-white/50">
            Subscription cycle, independent exam-pack &amp; transcription buckets, storage, and
            payment history (INR · Razorpay).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {summary.gatewayMode === "test" && (
            <span
              className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              data-testid="billing-test-mode-badge"
            >
              Test Mode
            </span>
          )}
          <span className="rounded-full bg-paper px-2.5 py-0.5 text-xs font-semibold text-ink dark:bg-graphite-800 dark:text-white">
            {subscription.planLabel}
            {subscription.billingInterval ? ` (${subscription.billingInterval})` : ""}
          </span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadgeColor}`}>
            {subscription.status}
          </span>
          <Link href="/pricing">
            <Button variant="secondary" size="sm">
              Full Pricing
              <ArrowUpRight className="ml-1 h-3.5 w-3.5" />
            </Button>
          </Link>
        </div>
      </div>

      {/* Subscription lifecycle notices */}
      <div className="grid grid-cols-1 gap-2 rounded-lg border border-line/60 bg-paper/60 p-3 text-xs dark:border-line-dark/60 dark:bg-graphite-950/60 sm:grid-cols-3">
        <div>
          <span className="block text-[11px] text-ink-faint dark:text-white/40">
            Monthly Quota Reset
          </span>
          <span className="font-mono text-ink dark:text-white">
            {new Date(subscription.entitlementCycleEnd).toLocaleDateString()}
          </span>
        </div>
        <div>
          <span className="block text-[11px] text-ink-faint dark:text-white/40">
            Paid Through / Renewal
          </span>
          <span className="font-mono text-ink dark:text-white">
            {subscription.currentPeriodEnd
              ? new Date(subscription.currentPeriodEnd).toLocaleDateString()
              : "Free baseline"}
          </span>
        </div>
        <div className="flex items-center justify-between sm:justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            loading={busyAction === "reconcile"}
            onClick={handleReconcile}
          >
            <RefreshCw className="mr-1 h-3.5 w-3.5" />
            Sync Billing
          </Button>
          {subscription.canonicalPlan !== "FREE" && !subscription.cancelAtPeriodEnd && (
            <Button
              variant="secondary"
              size="sm"
              loading={busyAction === "cancel"}
              onClick={handleCancelSubscription}
            >
              Cancel Renewal
            </Button>
          )}
        </div>
      </div>

      {subscription.status === "PAST_DUE" && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Your subscription renewal payment is past due.
            {subscription.graceUntil
              ? ` Paid features remain accessible during recovery grace until ${new Date(subscription.graceUntil).toLocaleString()}.`
              : " Your account has returned to Free entitlements while preserving all purchased credits."}
          </span>
        </div>
      )}

      {subscription.cancelAtPeriodEnd && subscription.currentPeriodEnd && (
        <div className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink-muted dark:border-line-dark dark:bg-graphite-800 dark:text-white/70">
          Cancellation scheduled: paid access continues through{" "}
          <strong>{new Date(subscription.currentPeriodEnd).toLocaleDateString()}</strong>. Any
          purchased transcription credits remain preserved after expiration.
        </div>
      )}

      {subscription.pendingPlan && (
        <div className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink-muted dark:border-line-dark dark:bg-graphite-800 dark:text-white/70">
          Scheduled plan change to <strong>{subscription.pendingPlan}</strong>
          {subscription.pendingBillingInterval ? ` (${subscription.pendingBillingInterval})` : ""} at
          the end of the current billing period.
        </div>
      )}

      {storage.overLimit && (
        <div className="flex items-start gap-2 rounded-lg border border-signal-danger/40 bg-signal-danger/10 px-3 py-2.5 text-xs text-signal-danger dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <strong>Storage over limit ({formatBytes(storage.usedBytes)} / {formatBytes(storage.limitBytes)}):</strong>{" "}
            Your existing files are safely preserved and remain readable/exportable. Delete unused
            files or upgrade to Plus/Pro to upload new storage-consuming materials.
          </div>
        </div>
      )}

      {/* SEPARATE ENTITLEMENT BUCKETS BREAKDOWN */}
      <div className="space-y-4 border-t border-line/60 pt-4 dark:border-line-dark/60">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-faint dark:text-white/40">
            Quota &amp; Entitlement Buckets
          </h3>
          <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
            Flashcard Reviews: Unlimited
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {resOrder.map(({ key, label, unit }) => {
            const r = entitlements.resources[key];
            const formatVal = (v: number) =>
              unit === "min" ? `${Math.floor(v / 60)}m` : v.toLocaleString("en-IN");

            return (
              <div
                key={key}
                className="rounded-lg border border-line/70 bg-paper/50 p-3 dark:border-line-dark/70 dark:bg-graphite-950/50 space-y-1.5"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-ink dark:text-white">{label}</span>
                  <span className="font-mono font-semibold text-ink dark:text-white">
                    {formatVal(r.totalAvailable)} avail
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-ink-muted dark:text-white/60">
                  <span>
                    Plan cycle: <strong className="font-mono">{formatVal(r.subscriptionRemaining)}</strong>
                    /{formatVal(r.subscriptionInitial)}
                  </span>
                  <span>
                    Add-on packs: <strong className="font-mono">{formatVal(r.purchasedRemaining)}</strong>
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Storage & Structural Capacity */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-1">
          <div className="rounded-lg border border-line/70 bg-paper/50 p-3 dark:border-line-dark/70 dark:bg-graphite-950/50 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-ink dark:text-white">Cloud Storage</span>
              <span className="font-mono text-ink dark:text-white">
                {formatBytes(storage.usedBytes)} / {formatBytes(storage.limitBytes)} ({storage.percentUsed}%)
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-line/60 dark:bg-line-dark/60">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  storage.overLimit ? "bg-signal-danger" : "bg-signal-info"
                }`}
                style={{ width: `${Math.min(100, storage.percentUsed)}%` }}
              />
            </div>
            <p className="text-[11px] text-ink-faint dark:text-white/40">
              Max file size: {Math.round(limits.maxFileSizeBytes / (1024 * 1024))} MB per file
            </p>
          </div>

          <div className="rounded-lg border border-line/70 bg-paper/50 p-3 dark:border-line-dark/70 dark:bg-graphite-950/50 space-y-1 text-xs">
            <span className="font-medium text-ink dark:text-white">Workspace &amp; Groups</span>
            <div className="grid grid-cols-2 gap-1 text-[11px] text-ink-muted dark:text-white/60 pt-1">
              <span>
                Subjects: <strong className="font-mono">{structuralCounts.activeSubjects}</strong> /{" "}
                {limits.maxActiveSubjects ?? "∞"}
              </span>
              <span>
                Topics: <strong className="font-mono">{structuralCounts.totalTopics}</strong> /{" "}
                {limits.maxTopicsTotal ?? "∞"}
              </span>
              <span>
                Notes: <strong className="font-mono">{structuralCounts.savedNotes}</strong> /{" "}
                {limits.maxSavedNotes ?? "∞"}
              </span>
              <span>
                Groups: <strong className="font-mono">{structuralCounts.groupsJoined}</strong> /{" "}
                {limits.maxGroupsJoined}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* ACTIVE EXAM PACKS & TRANSCRIPTION PACKS */}
      {(entitlements.activeExamPacks.length > 0 || entitlements.transcriptionPacks.length > 0) && (
        <div className="space-y-3 border-t border-line/60 pt-4 dark:border-line-dark/60">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-faint dark:text-white/40">
            Active Purchased Buckets
          </h3>

          {entitlements.activeExamPacks.map((pack, idx) => (
            <div
              key={`${pack.purchaseOrderId ?? pack.productId}-${idx}`}
              className="rounded-lg border border-accent/30 bg-accent-soft/20 p-3 text-xs space-y-1.5 dark:bg-accent-soft/10"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-ink dark:text-white">
                  <Layers className="h-3.5 w-3.5 text-accent" />
                  {pack.name}
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-muted dark:text-white/70">
                  <Clock className="h-3 w-3" />
                  Expires {new Date(pack.expiresAt).toLocaleString()}
                </span>
              </div>
              <div className="flex flex-wrap gap-3 text-[11px] text-ink-muted dark:text-white/70">
                {pack.buckets.map((b) => (
                  <span key={b.id}>
                    {b.resourceType.replace("_", " ")}:{" "}
                    <strong className="font-mono text-ink dark:text-white">
                      {b.availableQuantity}/{b.initialQuantity}
                    </strong>
                  </span>
                ))}
              </div>
            </div>
          ))}

          {entitlements.transcriptionPacks.map((tp, idx) => (
            <div
              key={`${tp.purchaseOrderId ?? tp.productId}-${idx}`}
              className="rounded-lg border border-signal-info/30 bg-signal-info/5 p-3 text-xs flex flex-wrap items-center justify-between gap-2"
            >
              <span className="inline-flex items-center gap-1.5 font-semibold text-ink dark:text-white">
                <Mic className="h-3.5 w-3.5 text-signal-info" />
                {tp.name} (FIFO · No Expiry)
              </span>
              <span className="font-mono text-[11px] text-ink dark:text-white">
                {tp.remainingMinutes} / {tp.initialMinutes} min remaining
              </span>
            </div>
          ))}
        </div>
      )}

      {/* SUBSCRIPTION PLANS & ADD-ON PACKS */}
      <div className="space-y-4 border-t border-line/60 pt-4 dark:border-line-dark/60">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-faint dark:text-white/40">
            Upgrade Subscription
          </h3>
          <div className="inline-flex rounded-md border border-line bg-paper p-0.5 text-[11px] dark:border-line-dark dark:bg-graphite-900">
            <button
              type="button"
              onClick={() => setBillingInterval("month")}
              className={`rounded px-2 py-1 font-medium ${
                billingInterval === "month"
                  ? "bg-ink text-paper dark:bg-white dark:text-graphite-950"
                  : "text-ink-muted dark:text-white/60"
              }`}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => setBillingInterval("year")}
              className={`rounded px-2 py-1 font-medium ${
                billingInterval === "year"
                  ? "bg-ink text-paper dark:bg-white dark:text-graphite-950"
                  : "text-ink-muted dark:text-white/60"
              }`}
            >
              Annual (upfront)
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(["PLUS", "PRO"] as const).map((tier) => {
            const isCurrent = subscription.canonicalPlan === tier;
            const product = catalog.subscriptions.find(
              (p) => p.planTier === tier && p.billingInterval === billingInterval
            );
            if (!product) return null;
            return (
              <div
                key={product.id}
                className={`flex flex-col justify-between rounded-xl border p-4 ${
                  isCurrent
                    ? "border-accent bg-accent-soft/20 ring-1 ring-accent"
                    : "border-line bg-paper-raised dark:border-line-dark dark:bg-graphite-900"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-display text-sm font-bold">{product.name}</span>
                    <span className="font-mono text-xs font-semibold text-accent-strong">
                      ₹{product.priceInr.toLocaleString("en-IN")} /{" "}
                      {billingInterval === "year" ? "year" : "mo"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-ink-muted dark:text-white/60">
                    {product.description}
                  </p>
                </div>
                <div className="mt-3">
                  {isCurrent ? (
                    <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Current Tier
                    </div>
                  ) : (
                    <Button
                      variant="secondary"
                      className="w-full"
                      loading={busyAction === `change:${tier}` || busyAction === `checkout:${product.id}`}
                      disabled={!summary.gatewayConfigured}
                      onClick={() => handlePlanChange(tier)}
                    >
                      <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                      {summary.gatewayConfigured
                        ? `Switch to ${tier}`
                        : `${tier} (Razorpay unconfigured)`}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* One-time Exam & Transcription Packs Quick Buy */}
        <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
          <div className="space-y-2 rounded-lg border border-line/70 p-3 dark:border-line-dark/70">
            <p className="text-xs font-semibold text-ink dark:text-white">
              One-Time Exam Packs (No transcription · Temporary)
            </p>
            <div className="space-y-1.5">
              {catalog.examPacks.map((pack) => (
                <div key={pack.id} className="flex items-center justify-between text-xs">
                  <span className="text-ink-muted dark:text-white/70">
                    {pack.name} ({pack.durationLabel})
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={busyAction === `checkout:${pack.id}`}
                    disabled={!summary.gatewayConfigured}
                    onClick={() => handleCheckout(pack.id)}
                  >
                    ₹{pack.priceInr}
                  </Button>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-line/70 p-3 dark:border-line-dark/70">
            <p className="text-xs font-semibold text-ink dark:text-white">
              Transcription Packs (No expiry · Transcription only)
            </p>
            <div className="space-y-1.5">
              {catalog.transcriptionPacks.map((pack) => (
                <div key={pack.id} className="flex items-center justify-between text-xs">
                  <span className="text-ink-muted dark:text-white/70">{pack.name}</span>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={busyAction === `checkout:${pack.id}`}
                    disabled={!summary.gatewayConfigured}
                    onClick={() => handleCheckout(pack.id)}
                  >
                    ₹{pack.priceInr}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* BILLING & USAGE HISTORY */}
      <div className="space-y-3 border-t border-line/60 pt-4 dark:border-line-dark/60">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Receipt className="h-3.5 w-3.5 text-ink-faint dark:text-white/40" />
            <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-faint dark:text-white/40">
              Billing &amp; Usage History
            </h3>
          </div>
          <div className="flex gap-1 text-[11px]">
            {(["purchases", "refunds", "ledger"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setActiveHistoryTab(tab)}
                  className={`rounded px-2 py-1 capitalize ${
                    activeHistoryTab === tab
                      ? "bg-paper-raised font-medium text-ink shadow-subtle dark:bg-graphite-800 dark:text-white"
                      : "text-ink-muted dark:text-white/50"
                  }`}
                >
                  {tab === "refunds" ? "Disputes & Adjustments" : tab}
                </button>
            ))}
          </div>
        </div>

        {activeHistoryTab === "purchases" && (
          <div className="space-y-1.5 text-xs">
            {billingHistory.purchases.length === 0 ? (
              <p className="text-ink-faint dark:text-white/40">No purchases recorded yet.</p>
            ) : (
              billingHistory.purchases.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-line/50 px-3 py-2 dark:border-line-dark/50"
                >
                  <div>
                    <span className="font-medium text-ink dark:text-white">{p.productName}</span>
                    <span className="ml-2 font-mono text-[11px] text-ink-faint dark:text-white/40">
                      {new Date(p.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono">{formatInr(p.amountPaise)}</span>
                    <span className="rounded bg-paper px-1.5 py-0.5 font-mono text-[10px] dark:bg-graphite-800">
                      {p.status}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeHistoryTab === "refunds" && (
          <div className="space-y-1.5 text-xs">
            {billingHistory.refunds.length === 0 ? (
              <p className="text-ink-faint dark:text-white/40">
                No payment disputes or historical refund adjustments recorded.
              </p>
            ) : (
              billingHistory.refunds.map((r) => (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-line/50 px-3 py-2 dark:border-line-dark/50"
                >
                  <span>
                    {r.kind} · {r.reason ?? "Refund"}
                  </span>
                  <span className="font-mono">
                    {formatInr(r.amountPaise)} ({r.status})
                  </span>
                </div>
              ))
            )}
          </div>
        )}

        {activeHistoryTab === "ledger" && (
          <div className="space-y-1.5 text-xs">
            {billingHistory.recentLedger.length === 0 ? (
              <p className="text-ink-faint dark:text-white/40">No ledger activity yet.</p>
            ) : (
              billingHistory.recentLedger.slice(0, 10).map((l) => (
                <div
                  key={l.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-line/50 px-3 py-1.5 dark:border-line-dark/50"
                >
                  <span className="text-ink-muted dark:text-white/70">
                    <strong className="font-mono text-ink dark:text-white">{l.eventType}</strong> ·{" "}
                    {l.resourceType} ({l.entitlementSource ?? "SYSTEM"})
                  </span>
                  <span className="font-mono">
                    {l.quantityDelta >= 0 ? `+${l.quantityDelta}` : l.quantityDelta}
                  </span>
                </div>
              ))
            )}
          </div>
        )}

        {!summary.gatewayConfigured && (
          <p className="text-[11px] text-ink-faint dark:text-white/30">
            Razorpay API keys are not configured in this environment. Server-side plan quotas and
            entitlement buckets remain active.
          </p>
        )}

        <p
          className="text-[11px] text-ink-muted dark:text-white/50"
          data-testid="billing-no-refund-notice"
        >
          Refund initiation is currently unavailable. Cancelling a subscription stops future
          auto-renewals while preserving paid access until your current billing period ends.
        </p>
      </div>
    </section>
  );
}

function LegacyStripeBillingPanel({ initialSummary }: { initialSummary: UserBillingSummary }) {
  const [summary] = useState<UserBillingSummary>(initialSummary);
  const [loadingPlan, setLoadingPlan] = useState<string | null>(null);
  const [openingPortal, setOpeningPortal] = useState(false);

  const { subscription, usage, availablePlans, stripeConfigured } = summary;

  async function handleCheckout(planTier: string) {
    setLoadingPlan(planTier);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: planTier }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.url) {
        toast.error(data?.error ?? "Unable to start checkout.");
        return;
      }
      window.location.assign(data.url);
    } catch {
      toast.error("Unable to start checkout.");
    } finally {
      setLoadingPlan(null);
    }
  }

  async function handlePortal() {
    setOpeningPortal(true);
    try {
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.url) {
        toast.error(data?.error ?? "Unable to open billing portal.");
        return;
      }
      window.location.assign(data.url);
    } catch {
      toast.error("Unable to open billing portal.");
    } finally {
      setOpeningPortal(false);
    }
  }

  const statusBadgeColor =
    subscription.status === "ACTIVE" || subscription.status === "TRIALING"
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : subscription.status === "PAST_DUE"
        ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
        : "bg-zinc-500/10 text-ink-muted dark:text-white/60";

  return (
    <section className="card p-5 space-y-6" data-testid="billing-panel">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <CreditCard className="h-4 w-4 text-ink-muted dark:text-white/60" />
            <h2 className="font-display text-sm font-semibold text-ink dark:text-white">
              Plan &amp; Billing
            </h2>
          </div>
          <p className="mt-1 text-xs text-ink-muted dark:text-white/50">
            Manage your subscription tier, monthly AI credits, and storage quota.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-paper px-2.5 py-0.5 text-xs font-semibold text-ink dark:bg-graphite-800 dark:text-white">
            {subscription.planLabel}
          </span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadgeColor}`}>
            {subscription.status}
          </span>
        </div>
      </div>

      <div className="space-y-4 border-t border-line/60 pt-4 dark:border-line-dark/60">
        <div>
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink-muted dark:text-white/60">AI Credits (monthly)</span>
            <span className="font-mono text-ink dark:text-white">
              {usage.ai.usedCredits.toLocaleString()} / {usage.ai.limitCredits.toLocaleString()} ({usage.ai.percentUsed}%)
            </span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-line/60 dark:bg-line-dark/60">
            <div
              className="h-full rounded-full bg-accent transition-all duration-300"
              style={{ width: `${Math.min(100, usage.ai.percentUsed)}%` }}
            />
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink-muted dark:text-white/60">Cloud Storage</span>
            <span className="font-mono text-ink dark:text-white">
              {formatBytes(usage.storage.usedBytes)} / {formatBytes(usage.storage.limitBytes)} ({usage.storage.percentUsed}%)
            </span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-line/60 dark:bg-line-dark/60">
            <div
              className="h-full rounded-full bg-signal-info transition-all duration-300"
              style={{ width: `${Math.min(100, usage.storage.percentUsed)}%` }}
            />
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink-muted dark:text-white/60">Recording Minutes (monthly)</span>
            <span className="font-mono text-ink dark:text-white">
              {usage.recording.usedMinutes.toLocaleString()} / {usage.recording.limitMinutes.toLocaleString()} min ({usage.recording.percentUsed}%)
            </span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-line/60 dark:bg-line-dark/60">
            <div
              className="h-full rounded-full bg-signal-success transition-all duration-300"
              style={{ width: `${Math.min(100, usage.recording.percentUsed)}%` }}
            />
          </div>
        </div>
      </div>

      <div className="space-y-3 border-t border-line/60 pt-4 dark:border-line-dark/60">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-faint dark:text-white/40">
            Available Plans
          </h3>
          {subscription.hasBillingCustomer && (
            <Button
              variant="secondary"
              size="sm"
              loading={openingPortal}
              disabled={!stripeConfigured}
              onClick={handlePortal}
            >
              Manage Billing
              <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
            </Button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {availablePlans
            .filter((p) => p.tier === "STUDENT" || p.tier === "PRO" || p.tier === "TEAM")
            .map((planOption) => {
              const isCurrent = subscription.plan === planOption.tier;
              return (
                <div
                  key={planOption.tier}
                  className={`flex flex-col justify-between rounded-xl border p-4 transition-all ${
                    isCurrent
                      ? "border-accent bg-accent-soft/30 shadow-subtle dark:border-accent/40 dark:bg-accent-soft/10 ring-1 ring-accent"
                      : "border-line bg-paper-raised dark:border-line-dark dark:bg-graphite-900"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between">
                      <span className="font-display text-sm font-bold text-ink dark:text-white">
                        {planOption.label}
                      </span>
                      <span className="font-mono text-xs font-semibold text-accent-strong">
                        {planOption.intervalLabel}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs text-ink-muted dark:text-white/50 leading-relaxed">
                      {planOption.description}
                    </p>
                  </div>
                  <div className="mt-3">
                    {isCurrent ? (
                      <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Current Plan
                      </div>
                    ) : (
                      <Button
                        variant="secondary"
                        className="w-full"
                        loading={loadingPlan === planOption.tier}
                        disabled={!planOption.checkoutAvailable}
                        onClick={() => handleCheckout(planOption.tier)}
                      >
                        <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                        {planOption.checkoutAvailable
                          ? `Upgrade to ${planOption.label}`
                          : `${planOption.label} (Stripe unconfigured)`}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
        </div>
      </div>
    </section>
  );
}
