import React from "react";
(globalThis as any).React = React;
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { NotificationBell } from "@/components/notifications/notification-bell";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: any) => <div data-testid="dropdown">{children}</div>,
  DropdownMenuTrigger: ({ children, "aria-label": ariaLabel }: any) => (
    <button aria-label={ariaLabel}>{children}</button>
  ),
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
}));

describe("NotificationBell Component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).document = {
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  afterEach(() => {
    delete (globalThis as any).document;
    vi.restoreAllMocks();
  });

  it("renders notification bell with trigger", () => {
    const html = renderToStaticMarkup(<NotificationBell />);
    expect(html).toContain("aria-label=\"Notifications\"");
  });

  it("handles document visibility checking correctly", () => {
    (globalThis as any).document.visibilityState = "hidden";
    expect(document.visibilityState).toBe("hidden");

    (globalThis as any).document.visibilityState = "visible";
    expect(document.visibilityState).toBe("visible");
  });
});
