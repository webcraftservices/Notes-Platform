import React from "react";
(globalThis as unknown as { React: typeof React }).React = React;
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import AppRouteError from "@/app/(app)/error";

vi.mock("@/components/shell/topbar", () => ({
  Topbar: ({ children }: { children: React.ReactNode }) => (
    <header data-testid="topbar">{children}</header>
  ),
}));

describe("Authenticated Route Error Boundary (Feature 17)", () => {
  it("renders within navigation shell including Topbar and main", () => {
    const error = new Error("Something broke on dashboard") as Error & { digest?: string };
    const reset = vi.fn();

    const html = renderToStaticMarkup(<AppRouteError error={error} reset={reset} />);

    // Topbar header is preserved
    expect(html).toContain('data-testid="topbar"');
    expect(html).toContain("<main");
    // Calm, non-technical error copy
    expect(html).toContain("We couldn&#x27;t display this page");
    // Try again button
    expect(html).toContain("Try again");
    // Link to dashboard
    expect(html).toContain('href="/dashboard"');
    expect(html).toContain("Go to Dashboard");
  });

  it("redacts internal database and technical details from error.message", () => {
    const error = new Error(
      "SELECT * FROM processing_jobs WHERE attempts = 3 -- column does not exist"
    ) as Error & { digest?: string };
    const reset = vi.fn();

    const html = renderToStaticMarkup(<AppRouteError error={error} reset={reset} />);

    expect(html).not.toContain("processing_jobs");
    expect(html).not.toContain("attempts");
    expect(html).not.toContain("SELECT");
    expect(html).toContain("An unexpected error occurred while displaying this page");
  });

  it("displays error digest code when available", () => {
    const error = new Error("Failed route load") as Error & { digest?: string };
    error.digest = "NEXT_DIGEST_XYZ_123";
    const reset = vi.fn();

    const html = renderToStaticMarkup(<AppRouteError error={error} reset={reset} />);

    expect(html).toContain("NEXT_DIGEST_XYZ_123");
  });

  it("renders safely without crashing when error is null", () => {
    const reset = vi.fn();
    const html = renderToStaticMarkup(<AppRouteError error={null as any} reset={reset} />);
    expect(html).toContain("We couldn&#x27;t display this page");
    expect(html).toContain("Try again");
    expect(html).toContain("Go to Dashboard");
  });

  it("renders safely without crashing when error is undefined", () => {
    const reset = vi.fn();
    const html = renderToStaticMarkup(<AppRouteError error={undefined as any} reset={reset} />);
    expect(html).toContain("We couldn&#x27;t display this page");
    expect(html).toContain("Try again");
    expect(html).toContain("Go to Dashboard");
  });
});
