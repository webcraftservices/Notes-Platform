"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Settings, PanelLeftClose, PanelLeft, CreditCard } from "lucide-react";
import { cn } from "@/lib/utils";
import { UserMenu } from "@/components/shell/user-menu";
import { NAV_ITEMS } from "@/components/shell/nav-items";
import { useUIStore } from "@/lib/stores/ui-store";
import { SimpleTooltip } from "@/components/ui/tooltip";

export function Sidebar({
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
  const pathname = usePathname();
  const collapsed = useUIStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUIStore((s) => s.toggleSidebar);

  return (
    <aside
      className={cn(
        "hidden h-screen shrink-0 flex-col border-r border-line/80 bg-paper transition-all duration-200 dark:border-line-dark/80 dark:bg-graphite-950 lg:flex",
        collapsed ? "w-16" : "w-60"
      )}
    >
      {/* Brand & Workspace Header */}
      <div
        className={cn(
          "flex h-14 items-center border-b border-line/40 dark:border-line-dark/40 px-3.5",
          collapsed ? "justify-center" : "justify-between"
        )}
      >
        <Link
          href="/home"
          className="flex items-center gap-2.5 overflow-hidden"
          title={workspaceName}
        >
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-ink text-xs font-display font-bold text-paper shadow-sm dark:bg-white dark:text-graphite-950">
            Z
          </div>
          {!collapsed && (
            <div className="min-w-0">
              <span className="block truncate font-display text-sm font-semibold text-ink dark:text-white leading-tight">
                {workspaceName}
              </span>
              <span className="block font-mono text-[10px] text-ink-faint dark:text-white/40 uppercase tracking-wider">
                Workspace
              </span>
            </div>
          )}
        </Link>
        {!collapsed && (
          <button
            onClick={toggleSidebar}
            className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-faint transition-colors hover:bg-paper-raised hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white"
            title="Collapse sidebar (⌘B)"
            aria-label="Collapse sidebar"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Navigation List */}
      <nav className="flex-1 space-y-1 overflow-y-auto px-2 py-3">
        {NAV_ITEMS.map((item) => {
          const active = pathname === item.href || pathname.startsWith(item.href + "/");
          const navLink = (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "group relative flex items-center rounded-md font-medium transition-all duration-150",
                collapsed
                  ? "h-10 w-10 mx-auto justify-center"
                  : "gap-2.5 px-2.5 py-2 text-[13.5px]",
                active
                  ? "bg-paper-raised text-ink shadow-subtle dark:bg-graphite-800 dark:text-white font-semibold"
                  : "text-ink-muted hover:bg-paper-raised/60 hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800/60 dark:hover:text-white"
              )}
            >
              {active && (
                <span
                  className={cn(
                    "absolute left-0 top-1/2 -translate-y-1/2 rounded-r-full bg-accent transition-all",
                    collapsed ? "h-5 w-1" : "h-4 w-0.5"
                  )}
                />
              )}
              <item.icon
                className={cn(
                  "shrink-0 transition-transform group-hover:scale-105",
                  collapsed ? "h-5 w-5" : "h-[17px] w-[17px]",
                  active ? "text-accent-strong" : "text-ink-faint dark:text-white/40"
                )}
                strokeWidth={active ? 2 : 1.75}
              />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </Link>
          );

          if (collapsed) {
            return (
              <SimpleTooltip key={item.href} content={item.label} side="right">
                {navLink}
              </SimpleTooltip>
            );
          }
          return navLink;
        })}
      </nav>

      {/* Footer & User Profile */}
      <div className="border-t border-line/60 p-2 dark:border-line-dark/60 space-y-1">
        {collapsed ? (
          <div className="flex flex-col items-center gap-1">
            <button
              onClick={toggleSidebar}
              className="flex h-9 w-9 items-center justify-center rounded-sm text-ink-faint transition-colors hover:bg-paper-raised hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white"
              title="Expand sidebar"
              aria-label="Expand sidebar"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
            <SimpleTooltip content="Settings" side="right">
              <Link
                href="/settings"
                className="flex h-9 w-9 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-paper-raised hover:text-ink dark:text-white/50 dark:hover:bg-graphite-800 dark:hover:text-white"
              >
                <Settings className="h-4 w-4" />
              </Link>
            </SimpleTooltip>
            <UserMenu
              userName={userName}
              userEmail={userEmail}
              userImage={userImage}
              planLabel={planLabel}
              collapsed={true}
            />
          </div>
        ) : (
          <>
            <Link
              href="/pricing"
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[13.5px] font-medium text-ink-muted transition-colors hover:bg-paper-raised/60 hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800/60 dark:hover:text-white"
            >
              <CreditCard className="h-[17px] w-[17px] text-ink-faint dark:text-white/40" strokeWidth={1.75} />
              Plans &amp; Packs
            </Link>
            <Link
              href="/settings"
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[13.5px] font-medium text-ink-muted transition-colors hover:bg-paper-raised/60 hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800/60 dark:hover:text-white"
            >
              <Settings className="h-[17px] w-[17px] text-ink-faint dark:text-white/40" strokeWidth={1.75} />
              Settings
            </Link>
            <UserMenu
              userName={userName}
              userEmail={userEmail}
              userImage={userImage}
              planLabel={planLabel}
              collapsed={false}
            />
          </>
        )}
      </div>
    </aside>
  );
}
