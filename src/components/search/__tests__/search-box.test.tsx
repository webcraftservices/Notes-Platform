import React from "react";
(globalThis as any).React = React;
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SearchBox } from "@/components/search/search-box";

const mockReplace = vi.fn();
let mockSearchParams = new URLSearchParams();
let capturedOnChange: ((e: any) => void) | null = null;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => mockSearchParams,
}));

vi.mock("@/components/ui/input", () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => {
    if (typeof props.onChange === "function" && props.placeholder?.includes("Search notes")) {
      capturedOnChange = props.onChange;
    }
    return <input {...props} />;
  },
}));

describe("SearchBox Component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockSearchParams = new URLSearchParams();
    capturedOnChange = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders with initial query in markup", () => {
    const html = renderToStaticMarkup(<SearchBox initialQuery="photosynthesis" />);
    expect(html).toContain("value=\"photosynthesis\"");
    expect(html).toContain("placeholder=\"Search notes, materials, subjects, topics, groups…\"");
  });

  it("debounces rapid keystrokes by 250ms and prevents query storm", () => {
    renderToStaticMarkup(<SearchBox initialQuery="" />);

    expect(capturedOnChange).toBeDefined();

    // Simulate keystrokes in rapid succession: 'p', 'ph', 'pho', 'phot', 'photo'
    capturedOnChange!({ target: { value: "p" } });
    vi.advanceTimersByTime(50);
    expect(mockReplace).not.toHaveBeenCalled();

    capturedOnChange!({ target: { value: "ph" } });
    vi.advanceTimersByTime(50);
    expect(mockReplace).not.toHaveBeenCalled();

    capturedOnChange!({ target: { value: "pho" } });
    vi.advanceTimersByTime(50);
    expect(mockReplace).not.toHaveBeenCalled();

    capturedOnChange!({ target: { value: "photo" } });
    vi.advanceTimersByTime(200); // Only 200ms elapsed since last keystroke (250ms not reached)
    expect(mockReplace).not.toHaveBeenCalled();

    // Advance remaining 50ms (total 250ms since last keystroke)
    vi.advanceTimersByTime(50);
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith("/search?q=photo");
  });

  it("clears query parameter when search input is empty", () => {
    mockSearchParams = new URLSearchParams("q=existing&mode=lexical");
    renderToStaticMarkup(<SearchBox initialQuery="existing" />);

    expect(capturedOnChange).toBeDefined();
    capturedOnChange!({ target: { value: "   " } });
    vi.advanceTimersByTime(250);

    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith("/search?mode=lexical");
  });
});
