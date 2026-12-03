import React from "react";
(globalThis as unknown as { React: typeof React }).React = React;
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import GlobalError from "@/app/global-error";

describe("Root Global Error Boundary (Feature 17)", () => {
  it("defines its own <html> and <body> tags for root crashes", () => {
    const error = new Error("Root layout failed to load") as Error & { digest?: string };
    const reset = vi.fn();

    const html = renderToStaticMarkup(<GlobalError error={error} reset={reset} />);

    expect(html).toContain("<html");
    expect(html).toContain("<body");
    expect(html).toContain("Application Error");
    expect(html).toContain("Try again");
  });

  it("sanitizes error message leaking database traces", () => {
    const error = new Error("Prisma client failed with database column error") as Error & { digest?: string };
    const reset = vi.fn();

    const html = renderToStaticMarkup(<GlobalError error={error} reset={reset} />);

    expect(html).not.toContain("Prisma");
    expect(html).not.toContain("column");
    expect(html).toContain("A critical error occurred while loading the application");
  });

  it("renders digest if present", () => {
    const error = new Error("Root failure") as Error & { digest?: string };
    error.digest = "ROOT_CRASH_999";
    const reset = vi.fn();

    const html = renderToStaticMarkup(<GlobalError error={error} reset={reset} />);

    expect(html).toContain("ROOT_CRASH_999");
  });

  it("renders safely without crashing when error is null", () => {
    const reset = vi.fn();
    const html = renderToStaticMarkup(<GlobalError error={null as any} reset={reset} />);
    expect(html).toContain("<html");
    expect(html).toContain("Application Error");
    expect(html).toContain("Try again");
  });

  it("renders safely without crashing when error is undefined", () => {
    const reset = vi.fn();
    const html = renderToStaticMarkup(<GlobalError error={undefined as any} reset={reset} />);
    expect(html).toContain("<html");
    expect(html).toContain("Application Error");
    expect(html).toContain("Try again");
  });
});
