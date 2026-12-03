import { Check, Loader2, AlertCircle } from "lucide-react";

export function SaveStatusIndicator({ status }: { status: "idle" | "saving" | "saved" | "error" }) {
  if (status === "saving") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-line/60 bg-paper px-2.5 py-0.5 font-mono text-[11px] text-ink-muted dark:border-line-dark/60 dark:bg-graphite-800 dark:text-white/60">
        <Loader2 className="h-3 w-3 animate-spin text-accent-strong" /> Saving…
      </span>
    );
  }
  if (status === "saved") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-signal-success/20 bg-signal-success/10 px-2.5 py-0.5 font-mono text-[11px] text-signal-success">
        <Check className="h-3 w-3" /> Saved
      </span>
    );
  }
  if (status === "error") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-signal-danger/20 bg-signal-danger/10 px-2.5 py-0.5 font-mono text-[11px] text-signal-danger">
        <AlertCircle className="h-3 w-3" /> Couldn&apos;t save
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink-faint dark:text-white/30">
      <span className="h-1.5 w-1.5 rounded-full bg-signal-success/60" /> All changes saved
    </span>
  );
}
