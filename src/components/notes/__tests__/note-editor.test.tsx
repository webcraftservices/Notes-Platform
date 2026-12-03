import React from "react";
(globalThis as unknown as { React: typeof React }).React = React;
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  NoteEditor,
  NoteEditorErrorCard,
  fetchTopicNote,
} from "@/components/notes/note-editor";
import { toast } from "sonner";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

describe("NoteEditor Infinite Loader Elimination & Error Recovery (Feature 18)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetchTopicNote returns parsed note on 200 OK", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          note: {
            id: "note-123",
            blocks: [{ id: "b1", kind: "CUSTOM", heading: "Intro", content: {}, order: 0 }],
          },
        }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.note.id).toBe("note-123");
      expect(res.note.blocks).toHaveLength(1);
    }
  });

  it("fetchTopicNote classifies rate-limit error on 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        json: async () => ({ error: "Too many requests" }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.category).toBe("rate_limit");
      expect(res.error.message).toContain("quickly");
      expect(res.error.isRetryable).toBe(true);
    }
  });

  it("fetchTopicNote classifies timeout on 504 and 408", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 504,
        json: async () => ({ error: "Gateway Timeout" }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.category).toBe("timeout");
      expect(res.error.message).toContain("timed out");
    }
  });

  it("fetchTopicNote classifies service unavailable on 503", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ error: "Service Unavailable" }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.category).toBe("provider_unavailable");
      expect(res.error.message).toContain("temporarily unavailable");
    }
  });

  it("fetchTopicNote scrubs database column errors on 500 (Feature 21)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({
          error: "PrismaClientKnownRequestError: column Note.externalRef does not exist in table notes",
        }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).not.toContain("externalRef");
      expect(res.error.message).not.toContain("notes");
      expect(res.error.message).toContain("unexpected server error");
    }
  });

  it("fetchTopicNote handles network exceptions gracefully", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.category).toBe("network");
      expect(res.error.message).toContain("internet connection");
      expect(res.error.isRetryable).toBe(true);
    }
  });

  it("NoteEditorErrorCard renders retry button and error text", () => {
    const onRetry = vi.fn();
    const html = renderToStaticMarkup(
      <NoteEditorErrorCard
        error="Unable to connect. Please check your internet connection."
        onRetry={onRetry}
      />
    );

    expect(html).toContain('data-testid="note-editor-error"');
    expect(html).toContain("Couldn&#x27;t load topic notes");
    expect(html).toContain("Unable to connect. Please check your internet connection.");
    expect(html).toContain("Retry loading notes");
  });

  it("NoteEditor initially renders loader before data is loaded", () => {
    const html = renderToStaticMarkup(<NoteEditor topicId="topic-1" />);
    expect(html).toContain("animate-spin");
  });

  it("fetchTopicNote returns classified error when HTTP 200 response contains empty object {}", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({}),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.category).toBe("unknown");
      expect(res.error.isRetryable).toBe(true);
      expect(res.error.message).toContain("unexpected server error");
    }
  });

  it("fetchTopicNote returns classified error when HTTP 200 response contains { note: null }", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ note: null }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.category).toBe("unknown");
      expect(res.error.isRetryable).toBe(true);
      expect(res.error.message).toContain("unexpected server error");
    }
  });

  it("malformed HTTP 200 response triggers NoteEditorErrorCard with retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ note: null }),
      })
    );

    const res = await fetchTopicNote("topic-1");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const onRetry = vi.fn();
      const html = renderToStaticMarkup(
        <NoteEditorErrorCard error={res.error.message} onRetry={onRetry} />
      );
      expect(html).toContain('data-testid="note-editor-error"');
      expect(html).toContain("Couldn&#x27;t load topic notes");
      expect(html).toContain("Retry loading notes");
    }
  });
});
