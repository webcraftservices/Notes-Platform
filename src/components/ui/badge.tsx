import { cn } from "@/lib/utils";

export function Badge({
  className,
  variant = "default",
  children,
}: {
  className?: string;
  variant?: "default" | "accent" | "success" | "warning" | "danger" | "info" | "muted" | "outline";
  children: React.ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-wide transition-colors",
        variant === "default" && "bg-paper text-ink-muted border border-line/60 dark:bg-graphite-800 dark:text-white/60 dark:border-line-dark/60",
        variant === "accent" && "bg-accent-soft text-accent-strong border border-accent/20",
        variant === "success" && "bg-signal-success/10 text-signal-success border border-signal-success/20",
        variant === "warning" && "bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20",
        variant === "danger" && "bg-signal-danger/10 text-signal-danger border border-signal-danger/20",
        variant === "info" && "bg-signal-info/10 text-signal-info border border-signal-info/20",
        variant === "muted" && "bg-transparent text-ink-faint dark:text-white/30",
        variant === "outline" && "bg-transparent text-ink border border-line dark:border-line-dark dark:text-white/70",
        className
      )}
    >
      {children}
    </span>
  );
}
