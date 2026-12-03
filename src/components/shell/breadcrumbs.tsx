import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export interface Crumb {
  label: string;
  href?: string;
}

export function Breadcrumbs({ trail }: { trail: Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm whitespace-nowrap overflow-hidden">
      {trail.map((crumb, i) => {
        const isLast = i === trail.length - 1;
        return (
          <span key={i} className="flex min-w-0 items-center gap-1.5">
            {i > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-faint" />}
            {crumb.href && !isLast ? (
              <Link
                href={crumb.href}
                className="min-w-0 max-w-[120px] truncate text-ink-muted hover:text-ink sm:max-w-[200px] dark:text-white/50 dark:hover:text-white"
                title={crumb.label}
              >
                {crumb.label}
              </Link>
            ) : (
              <span
                className={cn(
                  "min-w-0 max-w-[120px] truncate sm:max-w-[200px]",
                  isLast ? "font-medium text-ink dark:text-white" : "text-ink-muted dark:text-white/50"
                )}
                title={crumb.label}
              >
                {crumb.label}
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}
