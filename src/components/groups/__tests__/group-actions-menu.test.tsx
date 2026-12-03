import React from "react";
(globalThis as any).React = React;
import { describe, expect, it, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const pushMock = vi.fn();
const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
    refresh: refreshMock,
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: any) => <div data-testid="dropdown-root">{children}</div>,
  DropdownMenuTrigger: ({ children, ...props }: any) => (
    <button data-testid="dropdown-trigger" {...props}>
      {children}
    </button>
  ),
  DropdownMenuContent: ({ children }: any) => <div data-testid="dropdown-content">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: any) => (
    <button data-testid="dropdown-item" onClick={onSelect}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/confirm-dialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmLabel,
  }: {
    open: boolean;
    title: string;
    confirmLabel: string;
  }) =>
    open ? (
      <div data-testid="confirm-dialog">
        <span>{title}</span>
        <button>{confirmLabel}</button>
      </div>
    ) : null,
}));

import { GroupActionsMenu } from "../group-actions-menu";

describe("GroupActionsMenu rendering and actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders delete action for group owner", () => {
    const html = renderToStaticMarkup(
      <GroupActionsMenu
        groupId="grp-123"
        groupName="Physics Club"
        role="OWNER"
        currentUserId="usr-1"
      />
    );

    expect(html).toContain("Delete group");
    expect(html).not.toContain("Leave group");
  });

  it("renders leave action for non-owner member", () => {
    const html = renderToStaticMarkup(
      <GroupActionsMenu
        groupId="grp-456"
        groupName="Math Club"
        role="MEMBER"
        currentUserId="usr-2"
      />
    );

    expect(html).toContain("Leave group");
    expect(html).not.toContain("Delete group");
  });

  it("source code does not call router.refresh() on delete or leave (prevents 404 race condition)", () => {
    const fs = require("fs");
    const path = require("path");
    const source = fs.readFileSync(
      path.resolve(__dirname, "../group-actions-menu.tsx"),
      "utf-8"
    );
    expect(source).not.toContain("router.refresh()");
  });
});
