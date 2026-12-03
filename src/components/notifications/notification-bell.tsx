"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { formatDistanceToNow } from "date-fns";
import { Bell } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
} from "@/components/ui/dropdown-menu";

interface NotificationData {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}

/**
 * Notification entry point for the authenticated shell, per spec §10
 * ("bell icon in the header, unread badge, dropdown, mark as read,
 * navigate on click"). Lives in Topbar so it's on every authenticated
 * page without redesigning the shell.
 *
 * Polls `GET /api/notifications?unread=true` every 30s for the unread
 * count — no realtime infrastructure exists yet in this codebase (no
 * websockets/SSE anywhere), so polling is the smallest correct behavior
 * rather than a half-built realtime layer. The dropdown itself fetches
 * the fuller list lazily, only when opened.
 */
// Module-level cache to prevent redundant immediate fetches across internal navigations
let cachedUnreadCount = 0;
let lastUnreadFetchTime = 0;
const UNREAD_CACHE_TTL_MS = 15_000;

export function formatNotificationDistance(createdAt: string | Date | null | undefined): string {
  if (!createdAt) return "recently";
  try {
    const d = new Date(createdAt);
    return !isNaN(d.getTime()) ? formatDistanceToNow(d, { addSuffix: true }) : "recently";
  } catch {
    return "recently";
  }
}

export function NotificationBell() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(cachedUnreadCount);
  const [notifications, setNotifications] = useState<NotificationData[] | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function pollUnreadCount(force = false) {
      try {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;

        const now = Date.now();
        if (!force && now - lastUnreadFetchTime < UNREAD_CACHE_TTL_MS) {
          setUnreadCount(cachedUnreadCount);
          return;
        }

        const res = await fetch("/api/notifications?unread=true").catch(() => null);
        if (!res || !res.ok || cancelled) return;
        const raw = await res.json().catch(() => null);
        if (cancelled) return;
        const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const count = typeof body.unreadCount === "number" ? body.unreadCount : 0;
        cachedUnreadCount = count;
        lastUnreadFetchTime = Date.now();
        setUnreadCount(count);
      } catch {
        // Best-effort background polling must not emit unhandled rejections
      }
    }

    void pollUnreadCount();
    const interval = setInterval(() => {
      void pollUnreadCount(true);
    }, 30_000);

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void pollUnreadCount();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, []);

  async function handleOpenChange(next: boolean) {
    setOpen(next);
    if (next && notifications === null) {
      setLoading(true);
      try {
        const res = await fetch("/api/notifications").catch(() => null);
        if (!res || !res.ok) return;
        const raw = await res.json().catch(() => null);
        const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        if (Array.isArray(body.notifications)) {
          setNotifications(body.notifications as NotificationData[]);
        } else {
          setNotifications([]);
        }
        const count = typeof body.unreadCount === "number" ? body.unreadCount : 0;
        cachedUnreadCount = count;
        lastUnreadFetchTime = Date.now();
        setUnreadCount(count);
      } catch {
        setNotifications([]);
      } finally {
        setLoading(false);
      }
    }
  }

  async function handleClick(notification: NotificationData) {
    if (!notification.readAt) {
      setNotifications((prev) =>
        prev?.map((n) => (n.id === notification.id ? { ...n, readAt: new Date().toISOString() } : n)) ?? null,
      );
      cachedUnreadCount = Math.max(0, cachedUnreadCount - 1);
      lastUnreadFetchTime = Date.now();
      setUnreadCount((count) => Math.max(0, count - 1));
      await fetch(`/api/notifications/${notification.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ read: true }),
      }).catch(() => {});
    }
    setOpen(false);
    if (notification.link) router.push(notification.link);
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger
        className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-ink-muted transition-colors hover:text-ink dark:text-white/50 dark:hover:text-white"
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : "Notifications"}
      >
        <Bell className="h-[18px] w-[18px]" />
        {unreadCount > 0 && (
          <span className="absolute right-1 top-1 flex h-2 w-2 rounded-full bg-accent-strong" />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 p-0">
        <div className="border-b border-line px-3 py-2.5 dark:border-line-dark">
          <p className="font-display text-[13px] font-semibold text-ink dark:text-white">Notifications</p>
        </div>
        <div className="max-h-96 overflow-y-auto">
          {loading && (
            <p className="px-3 py-6 text-center text-sm text-ink-faint dark:text-white/40">Loading…</p>
          )}
          {!loading && notifications?.length === 0 && (
            <p className="px-3 py-6 text-center text-sm text-ink-faint dark:text-white/40">
              You&apos;re all caught up.
            </p>
          )}
          {!loading &&
            notifications?.map((notification) => {
              const formattedDistance = formatNotificationDistance(notification.createdAt);
              return (
                <button
                  key={notification.id}
                  onClick={() => handleClick(notification)}
                  className="flex w-full flex-col items-start gap-0.5 border-b border-line px-3 py-2.5 text-left transition-colors last:border-0 hover:bg-paper dark:border-line-dark dark:hover:bg-graphite-800"
                >
                  <div className="flex w-full items-start gap-2">
                    {!notification.readAt && (
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent-strong" />
                    )}
                    <p
                      className={`min-w-0 flex-1 text-[13px] ${notification.readAt ? "text-ink-muted dark:text-white/60" : "font-medium text-ink dark:text-white"}`}
                    >
                      {notification.title}
                    </p>
                  </div>
                  <p className="pl-3.5 text-xs text-ink-faint dark:text-white/40">
                    {formattedDistance}
                  </p>
                </button>
              );
            })}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
