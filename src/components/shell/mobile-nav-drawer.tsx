"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import * as Dialog from "@radix-ui/react-dialog";
import { X, Settings } from "lucide-react";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/lib/stores/ui-store";
import { NAV_ITEMS } from "@/components/shell/nav-items";
import { UserMenu } from "@/components/shell/user-menu";

/**
 * The mobile equivalent of the desktop Sidebar (spec §94 — "Mobile: Bottom
 * navigation or drawer"). Same nav items, same active-state logic, just a
 * slide-in panel instead of a persistent column, since a 240px fixed
 * sidebar doesn't fit a phone viewport.
 */
export function MobileNavDrawer({
  userName,
  userEmail,
  userImage,
  workspaceName,
  planLabel,
}: {
  userName: string | null;
  userEmail: string;
  userImage: string | null;
  workspaceName: string;
  planLabel: string;
}) {
  const open = useUIStore((s) => s.mobileNavOpen);
  const setOpen = useUIStore((s) => s.setMobileNavOpen);
  const pathname = usePathname();

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-ink/30 backdrop-blur-sm dark:bg-black/70 lg:hidden" />
        <Dialog.Content className="fixed inset-y-0 left-0 z-50 flex w-72 flex-col bg-paper dark:bg-graphite-950 border-r border-line/80 dark:border-line-dark/80 shadow-2xl lg:hidden">
          <Dialog.Title className="sr-only">Navigation</Dialog.Title>
          <div className="flex h-14 items-center justify-between border-b border-line/40 dark:border-line-dark/40 px-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-7 w-7 items-center justify-center rounded-md bg-ink text-xs font-display font-bold text-paper shadow-sm dark:bg-white dark:text-graphite-950">
                Z
              </div>
              <span className="truncate font-display text-sm font-semibold text-ink dark:text-white">
                {workspaceName}
              </span>
            </div>
            <Dialog.Close className="rounded-sm p-1.5 text-ink-faint hover:bg-paper-raised hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white transition-colors">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>

          <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-3">
            {NAV_ITEMS.map((item) => {
              const active = pathname === item.href || pathname.startsWith(item.href + "/");
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setOpen(false)}
                  className={cn(
                    "relative flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium transition-colors",
                    active
                      ? "bg-paper-raised text-ink shadow-subtle dark:bg-graphite-800 dark:text-white font-semibold"
                      : "text-ink-muted hover:bg-paper-raised/60 hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800/60 dark:hover:text-white"
                  )}
                >
                  {active && (
                    <span className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-1 rounded-r-full bg-accent" />
                  )}
                  <item.icon
                    className={cn(
                      "h-[18px] w-[18px]",
                      active ? "text-accent-strong" : "text-ink-faint dark:text-white/40"
                    )}
                    strokeWidth={active ? 2 : 1.75}
                  />
                  {item.label}
                </Link>
              );
            })}
          </nav>

          <div className="border-t border-line/60 px-3 py-3 dark:border-line-dark/60">
            <Link
              href="/settings"
              onClick={() => setOpen(false)}
              className="mb-1 flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-ink-muted hover:bg-paper-raised/60 hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800/60 dark:hover:text-white transition-colors"
            >
              <Settings className="h-[18px] w-[18px] text-ink-faint dark:text-white/40" strokeWidth={1.75} />
              Settings
            </Link>
            <UserMenu userName={userName} userEmail={userEmail} userImage={userImage} planLabel={planLabel} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
