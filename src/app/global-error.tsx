"use client";

import { useEffect } from "react";
import { AlertCircle, RotateCcw } from "lucide-react";
import { sanitizeErrorMessage } from "@/lib/safe-error";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Global root layout error caught:", error);
  }, [error]);

  const safeMessage = sanitizeErrorMessage(
    error?.message,
    "A critical error occurred while loading the application. Your notes and study data remain secure."
  );

  return (
    <html lang="en">
      <body className="flex min-h-screen flex-col items-center justify-center bg-paper p-6 text-center text-ink antialiased dark:bg-graphite-950 dark:text-white">
        <div className="mx-auto max-w-md rounded-xl border border-line/80 bg-paper-raised p-8 shadow-subtle dark:border-line-dark/80 dark:bg-graphite-900">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-signal-danger/10 text-signal-danger dark:bg-signal-danger/20">
            <AlertCircle className="h-6 w-6" />
          </div>
          <h1 className="mt-4 font-display text-xl font-bold tracking-tight text-ink dark:text-white">
            Application Error
          </h1>
          <p className="mt-2 text-sm text-ink-muted dark:text-white/60 leading-relaxed">
            {safeMessage}
          </p>
          <div className="mt-6 flex justify-center">
            <button
              onClick={() => reset()}
              type="button"
              className="inline-flex items-center justify-center gap-2 rounded-sm bg-ink px-4 py-2.5 text-sm font-medium text-paper shadow-sm hover:bg-ink/90 active:scale-[0.99] dark:bg-white dark:text-graphite-950 dark:hover:bg-white/90 transition-all"
            >
              <RotateCcw className="h-4 w-4" />
              Try again
            </button>
          </div>
          {error?.digest && (
            <p className="mt-6 font-mono text-[11px] text-ink-faint dark:text-white/30">
              Reference: {error?.digest}
            </p>
          )}
        </div>
      </body>
    </html>
  );
}
