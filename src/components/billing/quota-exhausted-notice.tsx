"use client";

import Link from "next/link";
import { AlertCircle, ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface QuotaExhaustedNoticeProps {
  resourceLabel: string;
  blockedAction: string;
  availableCount?: number;
  eligibleBucketsRemaining?: Array<{ name: string; remaining: string }>;
  recommendedHref?: string;
  recommendedLabel?: string;
}

export function QuotaExhaustedNotice({
  resourceLabel,
  blockedAction,
  availableCount = 0,
  eligibleBucketsRemaining = [],
  recommendedHref = "/settings#billing",
  recommendedLabel = "View plans & add-on packs",
}: QuotaExhaustedNoticeProps) {
  const hasRemainingOtherBuckets = eligibleBucketsRemaining.length > 0;

  return (
    <div
      role="alert"
      className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-ink dark:border-amber-400/30 dark:bg-amber-500/10 dark:text-white"
      data-testid="quota-exhausted-notice"
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="flex-1 space-y-2">
          <div>
            <p className="font-semibold text-ink dark:text-white">
              {resourceLabel} quota exhausted ({availableCount} remaining)
            </p>
            <p className="mt-0.5 text-ink-muted dark:text-white/70">
              Blocked action: <span className="font-medium">{blockedAction}</span>. No automatic
              charges or plan upgrades are triggered.
            </p>
          </div>

          {hasRemainingOtherBuckets && (
            <div className="rounded border border-line/60 bg-paper/70 px-2.5 py-2 dark:border-line-dark/60 dark:bg-graphite-900/60">
              <p className="font-medium text-ink dark:text-white/90">
                Other active resource buckets still available:
              </p>
              <ul className="mt-1 space-y-0.5 text-ink-muted dark:text-white/70">
                {eligibleBucketsRemaining.map((b) => (
                  <li key={b.name} className="flex items-center justify-between">
                    <span>{b.name}</span>
                    <span className="font-mono">{b.remaining}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!hasRemainingOtherBuckets && (
            <div>
              <Link href={recommendedHref}>
                <Button variant="secondary" size="sm">
                  {recommendedLabel}
                  <ArrowUpRight className="ml-1.5 h-3.5 w-3.5" />
                </Button>
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
