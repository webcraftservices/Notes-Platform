"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Clock, Sparkles, Mic, ShieldCheck, ArrowRight, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  SUBSCRIPTION_PLAN_SPECS,
  listExamPackProducts,
  listTranscriptionPackProducts,
  type BillingInterval,
  type CanonicalPlanTier,
} from "@/lib/billing/catalog";
import { startRazorpayProductCheckout } from "@/lib/billing/checkout-client";

interface PricingCatalogViewProps {
  isAuthenticated: boolean;
  currentPlan: CanonicalPlanTier | null;
  gatewayConfigured: boolean;
  gatewayMode?: "unconfigured" | "test" | "live";
}

function formatStorage(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function PricingCatalogView({
  isAuthenticated,
  currentPlan,
  gatewayConfigured,
  gatewayMode = "unconfigured",
}: PricingCatalogViewProps) {
  const router = useRouter();
  const [interval, setInterval] = useState<BillingInterval>("month");
  const [busyProductId, setBusyProductId] = useState<string | null>(null);

  const examPacks = listExamPackProducts();
  const transcriptionPacks = listTranscriptionPackProducts();
  const plans = [SUBSCRIPTION_PLAN_SPECS.FREE, SUBSCRIPTION_PLAN_SPECS.PLUS, SUBSCRIPTION_PLAN_SPECS.PRO];

  async function handleSelectProduct(productId: string) {
    if (!isAuthenticated) {
      router.push(`/sign-in?callbackUrl=${encodeURIComponent("/pricing")}`);
      return;
    }
    setBusyProductId(productId);
    try {
      const res = await startRazorpayProductCheckout({
        productId,
        onSuccess: () => {
          router.push("/settings#billing");
          router.refresh();
        },
      });
      if (res.ok) {
        router.refresh();
      }
    } finally {
      setBusyProductId(null);
    }
  }

  return (
    <div className="min-h-screen bg-paper text-ink dark:bg-graphite-950 dark:text-white">
      {/* Header Bar */}
      <header className="border-b border-line/70 bg-paper/90 backdrop-blur-sm dark:border-line-dark/70 dark:bg-graphite-950/90 sticky top-0 z-20">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3.5 sm:px-6">
          <Link href={isAuthenticated ? "/home" : "/welcome"} className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-ink text-xs font-display font-bold text-paper dark:bg-white dark:text-graphite-950">
              Z
            </div>
            <span className="font-display text-base font-semibold tracking-tight">Zenote</span>
          </Link>
          <div className="flex items-center gap-3">
            {gatewayMode === "test" && (
              <span
                className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                data-testid="razorpay-test-mode-badge"
              >
                Razorpay Test Mode
              </span>
            )}
            {isAuthenticated ? (
              <Link href="/settings">
                <Button variant="secondary" size="sm">
                  Billing &amp; Usage Dashboard
                </Button>
              </Link>
            ) : (
              <>
                <Link href="/sign-in" className="text-xs font-medium text-ink-muted hover:text-ink dark:text-white/60 dark:hover:text-white">
                  Sign in
                </Link>
                <Link href="/sign-up">
                  <Button size="sm">Get started free</Button>
                </Link>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-16 px-4 py-12 sm:px-6 sm:py-16">
        {/* Hero */}
        <section className="mx-auto max-w-2xl text-center space-y-4">
          <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-accent-strong dark:text-accent">
            Transparent Pricing · INR (₹)
          </p>
          <h1 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">
            Study without surprise bills.
          </h1>
          <p className="text-sm leading-relaxed text-ink-muted dark:text-white/60">
            Choose a monthly or annual subscription, add a temporary one-time exam pack when finals
            hit, or buy non-expiring transcription hours separately. Every quota bucket is tracked
            independently.
          </p>
        </section>

        {/* SECTION 1: SUBSCRIPTION PLANS */}
        <section aria-labelledby="subscriptions-heading" className="space-y-8" data-testid="pricing-subscriptions">
          <div className="flex flex-col items-start justify-between gap-4 border-b border-line/60 pb-5 dark:border-line-dark/60 sm:flex-row sm:items-end">
            <div>
              <h2 id="subscriptions-heading" className="font-display text-2xl font-semibold">
                1. Subscription Plans
              </h2>
              <p className="mt-1 text-xs text-ink-muted dark:text-white/60">
                No free trials. Monthly plans bill monthly; annual plans are billed upfront for 12
                months and reset quotas every month.
              </p>
            </div>

            {/* Monthly / Annual Toggle */}
            <div
              role="group"
              aria-label="Billing interval"
              className="inline-flex rounded-lg border border-line bg-paper-raised p-1 dark:border-line-dark dark:bg-graphite-900"
            >
              <button
                type="button"
                onClick={() => setInterval("month")}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  interval === "month"
                    ? "bg-ink text-paper dark:bg-white dark:text-graphite-950"
                    : "text-ink-muted hover:text-ink dark:text-white/60 dark:hover:text-white"
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                onClick={() => setInterval("year")}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  interval === "year"
                    ? "bg-ink text-paper dark:bg-white dark:text-graphite-950"
                    : "text-ink-muted hover:text-ink dark:text-white/60 dark:hover:text-white"
                }`}
              >
                Annual (upfront)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            {plans.map((plan) => {
              const isFree = plan.tier === "FREE";
              const isPlus = plan.tier === "PLUS";
              const isCurrent = currentPlan === plan.tier;
              const priceInr =
                isFree
                  ? 0
                  : interval === "year" && plan.annualPriceInr !== null
                    ? plan.annualPriceInr
                    : plan.monthlyPriceInr;
              const productId =
                isFree
                  ? "sub_free"
                  : interval === "year"
                    ? plan.tier === "PLUS"
                      ? "sub_plus_annual"
                      : "sub_pro_annual"
                    : plan.tier === "PLUS"
                      ? "sub_plus_monthly"
                      : "sub_pro_monthly";

              return (
                <div
                  key={plan.tier}
                  className={`card flex flex-col justify-between p-6 ${
                    isPlus ? "ring-1 ring-accent border-accent/60" : ""
                  }`}
                >
                  <div className="space-y-5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-display text-lg font-semibold">{plan.label}</h3>
                        <p className="mt-1 text-xs text-ink-muted dark:text-white/60">{plan.tagline}</p>
                      </div>
                      {isCurrent && (
                        <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          Current
                        </span>
                      )}
                    </div>

                    <div className="border-y border-line/60 py-4 dark:border-line-dark/60">
                      <div className="flex items-baseline gap-1.5">
                        <span className="font-display text-3xl font-semibold">
                          ₹{priceInr.toLocaleString("en-IN")}
                        </span>
                        <span className="text-xs text-ink-muted dark:text-white/50">
                          {isFree ? "/ forever" : interval === "year" ? "/ year (billed upfront)" : "/ month"}
                        </span>
                      </div>
                      {!isFree && interval === "year" && (
                        <p className="mt-1.5 text-[11px] text-ink-muted dark:text-white/60">
                          Charged ₹{priceInr.toLocaleString("en-IN")} upfront today. Monthly
                          quotas refresh each month (12 monthly cycles, unused quotas do not carry forward).
                        </p>
                      )}
                    </div>

                    <ul className="space-y-2 text-xs">
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Subjects:{" "}
                          <strong>{plan.maxActiveSubjects ?? "Unlimited*"}</strong> · Topics:{" "}
                          <strong>{plan.maxTopicsTotal ?? "Unlimited*"}</strong> · Saved notes:{" "}
                          <strong>{plan.maxSavedNotes ?? "Unlimited*"}</strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Materials/uploads: <strong>{plan.materialsPerMonth}/month</strong> (max{" "}
                          {Math.round(plan.maxFileSizeBytes / (1024 * 1024))} MB per file)
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          AI note generations: <strong>{plan.aiNoteGenerationsPerMonth}/month</strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          AI Tutor messages: <strong>{plan.aiTutorMessagesPerMonth.toLocaleString("en-IN")}/month</strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          AI quizzes: <strong>{plan.aiQuizzesPerMonth}/month</strong> · Flashcard batches:{" "}
                          <strong>{plan.flashcardBatchesPerMonth}/month</strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Flashcard reviews: <strong>Unlimited</strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Transcription: <strong>{plan.transcriptionMinutesPerMonth / 60} hours/month</strong>{" "}
                          ({plan.transcriptionMinutesPerMonth} min)
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Storage: <strong>{formatStorage(plan.storageBytes)}</strong> · Groups:{" "}
                          <strong>Up to {plan.maxGroupsJoined}</strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Semantic search:{" "}
                          <strong>
                            {plan.semanticSearchTier === "LIMITED"
                              ? `Limited (${plan.semanticSearchesPerMonth}/mo)`
                              : plan.semanticSearchTier === "ENHANCED"
                                ? `Enhanced (${plan.semanticSearchesPerMonth}/mo)`
                                : `Higher (${plan.semanticSearchesPerMonth.toLocaleString("en-IN")}/mo)`}
                          </strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          AI material Q&amp;A:{" "}
                          <strong>
                            {plan.aiMaterialQaTier === "LIMITED"
                              ? `Limited (${plan.aiMaterialQaMessagesPerMonth}/mo)`
                              : "Included"}
                          </strong>{" "}
                          · Analytics:{" "}
                          <strong>
                            {plan.learningAnalyticsTier === "BASIC"
                              ? "Basic"
                              : plan.learningAnalyticsTier === "INCLUDED"
                                ? "Included"
                                : "Advanced"}
                          </strong>
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="h-3.5 w-3.5 shrink-0 text-signal-success" />
                        <span>
                          Priority processing:{" "}
                          <strong>
                            {plan.priorityProcessing === "NONE"
                              ? "Not included"
                              : plan.priorityProcessing === "STANDARD"
                                ? "Standard"
                                : "Where technically feasible"}
                          </strong>
                        </span>
                      </li>
                    </ul>
                  </div>

                  <div className="mt-6 pt-4 border-t border-line/60 dark:border-line-dark/60">
                    {isFree ? (
                      <Link href={isAuthenticated ? "/home" : "/sign-up"} className="block">
                        <Button variant="secondary" className="w-full">
                          {isAuthenticated ? "Continue on Free" : "Start Free"}
                        </Button>
                      </Link>
                    ) : (
                      <Button
                        className="w-full"
                        loading={busyProductId === productId}
                        disabled={isAuthenticated && !gatewayConfigured}
                        onClick={() => handleSelectProduct(productId)}
                      >
                        {isAuthenticated && !gatewayConfigured
                          ? "Razorpay unconfigured in env"
                          : `Subscribe to ${plan.label} (${interval === "year" ? "Annual" : "Monthly"})`}
                        <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <p className="text-[11px] text-ink-faint dark:text-white/40">
            *Unlimited subjects, topics, and saved notes are subject to disclosed storage limits
            (5 GB Plus / 20 GB Pro) and reasonable technical fair-use ceilings. They do not grant
            unrestricted AI processing or unlimited storage.
          </p>
        </section>

        {/* SECTION 2: ONE-TIME EXAM PACKAGES */}
        <section aria-labelledby="exam-packs-heading" className="space-y-6" data-testid="pricing-exam-packs">
          <div className="border-b border-line/60 pb-4 dark:border-line-dark/60">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-accent" />
              <h2 id="exam-packs-heading" className="font-display text-2xl font-semibold">
                2. One-Time Exam Packages
              </h2>
            </div>
            <p className="mt-1 text-xs text-ink-muted dark:text-white/60">
              Temporary, additive study-resource packs. No auto-renewal. Consumed before your
              monthly subscription quota (soonest-expiring pack first).
            </p>
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-line bg-paper-raised px-3 py-2 text-[11px] text-ink-muted dark:border-line-dark dark:bg-graphite-900 dark:text-white/70">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-signal-info" />
              <span>
                Exam packages are <strong>not subscriptions</strong>. They do{" "}
                <strong>not</strong> include transcription minutes and do <strong>not</strong>{" "}
                unlock Plus/Pro storage, file-size limits, unlimited subjects/notes, groups,
                analytics, or priority processing. Unused quotas expire with the package.
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
            {examPacks.map((pack) => (
              <div key={pack.id} className="card flex flex-col justify-between p-5">
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="font-display text-base font-semibold">{pack.name}</h3>
                      <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-paper px-2 py-0.5 font-mono text-[11px] text-ink-muted dark:bg-graphite-800 dark:text-white/70">
                        <Clock className="h-3 w-3" />
                        Expires after {pack.durationLabel}
                      </span>
                    </div>
                    <span className="font-display text-2xl font-semibold">₹{pack.priceInr}</span>
                  </div>

                  <ul className="space-y-1.5 text-xs text-ink-muted dark:text-white/70">
                    <li>• AI note generations: <strong className="text-ink dark:text-white">{pack.grants.AI_NOTE}</strong></li>
                    <li>• AI Tutor messages: <strong className="text-ink dark:text-white">{pack.grants.AI_TUTOR}</strong></li>
                    <li>• AI quizzes: <strong className="text-ink dark:text-white">{pack.grants.AI_QUIZ}</strong></li>
                    <li>• Flashcard batches: <strong className="text-ink dark:text-white">{pack.grants.FLASHCARD_BATCH}</strong></li>
                    <li>• Flashcard reviews: <strong className="text-ink dark:text-white">Unlimited</strong></li>
                    <li>• Materials/uploads: <strong className="text-ink dark:text-white">Up to {pack.grants.MATERIAL_UPLOAD}</strong></li>
                    <li>• Transcription: <strong className="text-ink dark:text-white">Not included</strong></li>
                  </ul>
                </div>

                <div className="mt-5 pt-3 border-t border-line/60 dark:border-line-dark/60">
                  <Button
                    variant="secondary"
                    className="w-full"
                    loading={busyProductId === pack.id}
                    disabled={isAuthenticated && !gatewayConfigured}
                    onClick={() => handleSelectProduct(pack.id)}
                  >
                    {isAuthenticated && !gatewayConfigured
                      ? "Razorpay unconfigured in env"
                      : `Buy ${pack.name} — ₹${pack.priceInr}`}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* SECTION 3: ONE-TIME TRANSCRIPTION PACKAGES */}
        <section aria-labelledby="transcription-packs-heading" className="space-y-6" data-testid="pricing-transcription-packs">
          <div className="border-b border-line/60 pb-4 dark:border-line-dark/60">
            <div className="flex items-center gap-2">
              <Mic className="h-4 w-4 text-signal-info" />
              <h2 id="transcription-packs-heading" className="font-display text-2xl font-semibold">
                3. One-Time Transcription Packs
              </h2>
            </div>
            <p className="mt-1 text-xs text-ink-muted dark:text-white/60">
              Standalone transcription capacity. One-time purchase, no auto-renewal, does not expire
              under approved service terms, and consumed FIFO before your monthly subscription
              transcription allowance.
            </p>
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-line bg-paper-raised px-3 py-2 text-[11px] text-ink-muted dark:border-line-dark dark:bg-graphite-900 dark:text-white/70">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-signal-success" />
              <span>
                <strong>Transcription capacity only:</strong> Buying transcription packs does not
                grant AI note, Tutor, quiz, or flashcard credits, and never expires when your
                subscription changes or cancels.
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
            {transcriptionPacks.map((pack) => {
              const minutes = Math.round((pack.grants.TRANSCRIPTION_SECONDS ?? 0) / 60);
              return (
                <div key={pack.id} className="card flex flex-col justify-between p-5">
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-display text-base font-semibold">{pack.name}</h3>
                        <p className="mt-0.5 font-mono text-[11px] text-ink-muted dark:text-white/60">
                          {minutes.toLocaleString("en-IN")} minutes · No expiry
                        </p>
                      </div>
                      <span className="font-display text-2xl font-semibold">₹{pack.priceInr}</span>
                    </div>
                    <p className="text-xs text-ink-muted dark:text-white/70">
                      {pack.description}
                    </p>
                  </div>

                  <div className="mt-5 pt-3 border-t border-line/60 dark:border-line-dark/60">
                    <Button
                      variant="secondary"
                      className="w-full"
                      loading={busyProductId === pack.id}
                      disabled={isAuthenticated && !gatewayConfigured}
                      onClick={() => handleSelectProduct(pack.id)}
                    >
                      {isAuthenticated && !gatewayConfigured
                        ? "Razorpay unconfigured in env"
                        : `Buy ${pack.name} — ₹${pack.priceInr}`}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section
          aria-label="Billing and cancellation policy"
          className="rounded-lg border border-line/70 bg-paper-raised px-4 py-3 text-xs text-ink-muted dark:border-line-dark/70 dark:bg-graphite-900 dark:text-white/70"
          data-testid="pricing-policy-notice"
        >
          <strong>Billing Notice:</strong> Refunds are currently unavailable. Cancelling an active
          subscription stops future auto-renewals while preserving paid access through the end of
          your current billing period.
        </section>
      </main>
    </div>
  );
}
