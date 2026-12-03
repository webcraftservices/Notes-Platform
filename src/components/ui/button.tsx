import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/utils";
import { Loader2 } from "lucide-react";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "outline" | "danger" | "accent";
  size?: "sm" | "md" | "lg" | "icon";
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "primary", size = "md", loading, disabled, children, ...props }, ref) => {
    return (
      <button
        ref={ref}
        disabled={disabled || loading}
        className={cn(
          "inline-flex items-center justify-center gap-2 font-medium transition-all duration-150 select-none",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          // Sizing
          size === "sm" && "h-8 px-3 text-xs rounded-sm",
          size === "md" && "h-9 px-4 text-sm rounded-sm",
          size === "lg" && "h-11 px-5 text-sm rounded-md",
          size === "icon" && "h-9 w-9 p-0 rounded-sm shrink-0",
          // Variants
          variant === "primary" &&
            "bg-ink text-paper shadow-sm hover:bg-ink/90 active:scale-[0.99] dark:bg-white dark:text-graphite-950 dark:hover:bg-white/90",
          variant === "secondary" &&
            "border border-line bg-paper-raised text-ink shadow-subtle hover:bg-paper dark:border-line-dark dark:bg-graphite-800 dark:text-white dark:hover:bg-graphite-700",
          variant === "outline" &&
            "border border-line bg-transparent text-ink hover:bg-paper-raised dark:border-line-dark dark:text-white dark:hover:bg-graphite-800",
          variant === "ghost" &&
            "text-ink-muted hover:bg-paper-raised/80 hover:text-ink dark:text-white/70 dark:hover:bg-graphite-800/80 dark:hover:text-white",
          variant === "danger" &&
            "bg-signal-danger text-white hover:bg-signal-danger/90 active:scale-[0.99] dark:bg-signal-danger dark:hover:bg-signal-danger/90",
          variant === "accent" &&
            "bg-accent-soft text-accent-strong border border-accent/20 hover:bg-accent-soft/80 active:scale-[0.99]",
          className
        )}
        {...props}
      >
        {loading && <Loader2 className="h-4 w-4 animate-spin shrink-0" />}
        {children}
      </button>
    );
  }
);
Button.displayName = "Button";
