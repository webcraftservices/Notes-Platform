"use client";

import { startTransition, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, RotateCcw, LayoutDashboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Topbar } from "@/components/shell/topbar";
import { sanitizeErrorMessage } from "@/lib/safe-error";

export default function AppRouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  let router: { refresh: () => void } | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }

  useEffect(() => {
    // Client-side observation of unhandled route exception
    console.error("Authenticated route error boundary caught:", error);
  }, [error]);

  const safeMessage = sanitizeErrorMessage(
    error?.message,
    "An unexpected error occurred while displaying this page. Your notes and materials are safe."
  );

  return (
    <>
      <Topbar>
        <span className="text-sm font-medium text-ink-muted dark:text-white/70">
          Something went wrong
        </span>
      </Topbar>
      <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8">
        <div className="mx-auto max-w-lg rounded-xl border border-line/80 bg-paper-raised/60 p-6 sm:p-8 text-center shadow-subtle dark:border-line-dark/80 dark:bg-graphite-900/60 my-8">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-signal-danger/10 text-signal-danger dark:bg-signal-danger/20">
            <AlertCircle className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-display text-lg font-semibold text-ink dark:text-white">
            We couldn&apos;t display this page
          </h2>
          <p className="mt-2 text-sm text-ink-muted dark:text-white/60 leading-relaxed">
            {safeMessage}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Button
              onClick={() => {
                startTransition(() => {
                  router?.refresh();
                  reset();
                });
              }}
              variant="primary"
              className="gap-2"
            >
              <RotateCcw className="h-4 w-4" />
              Try again
            </Button>
            <Link
              href="/dashboard"
              className="inline-flex items-center justify-center gap-2 h-9 px-4 text-sm font-medium rounded-sm border border-line bg-paper-raised text-ink shadow-subtle hover:bg-paper dark:border-line-dark dark:bg-graphite-800 dark:text-white dark:hover:bg-graphite-700 transition-all select-none"
            >
              <LayoutDashboard className="h-4 w-4" />
              Go to Dashboard
            </Link>
          </div>
          {error?.digest && (
            <p className="mt-6 font-mono text-[11px] text-ink-faint dark:text-white/30">
              Reference: {error?.digest}
            </p>
          )}
        </div>
      </main>
    </>
  );
}
