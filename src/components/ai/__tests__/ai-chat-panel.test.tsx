import React, { act } from "react";
(globalThis as unknown as { React: typeof React }).React = React;
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
// @ts-expect-error jsdom lacks type declaration in project devDependencies
import { JSDOM } from "jsdom";
import {
  AIChatPanel,
  AIChatLoadErrorCard,
  AIChatSendErrorCard,
  fetchAIConversation,
  sendAIMessage,
} from "@/components/ai/ai-chat-panel";
import type { ClassifiedError } from "@/lib/safe-error";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

describe("AIChatPanel Infinite Loader Elimination & Error Recovery (Features 19, 20, 21)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("fetchAIConversation (Feature 19)", () => {
    it("returns conversation and messages on 200 OK", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: {
              id: "conv-1",
              messages: [
                { id: "m1", role: "USER", content: "Hi", createdAt: "2026-11-24T00:00:00Z" },
              ],
            },
          }),
        })
      );

      const res = await fetchAIConversation("topicId=t1");
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.conversation.id).toBe("conv-1");
        expect(res.conversation.messages).toHaveLength(1);
      }
    });

    it("classifies conversation load failure on 503 provider unavailable", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 503,
          json: async () => ({ error: "AI provider down" }),
        })
      );

      const res = await fetchAIConversation("topicId=t1");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("provider_unavailable");
        expect(res.error.message).toContain("temporarily unavailable");
        expect(res.error.isRetryable).toBe(true);
      }
    });

    it("classifies conversation load failure on network exception", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
      );

      const res = await fetchAIConversation("topicId=t1");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("network");
        expect(res.error.message).toContain("internet connection");
      }
    });

    it("returns classified error when HTTP 200 contains empty object {}", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({}),
        })
      );

      const res = await fetchAIConversation("topicId=t1");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("unknown");
        expect(res.error.isRetryable).toBe(true);
        expect(res.error.message).toContain("unexpected server error");
      }
    });

    it("returns classified error when HTTP 200 contains { conversation: null }", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ conversation: null }),
        })
      );

      const res = await fetchAIConversation("topicId=t1");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("unknown");
        expect(res.error.isRetryable).toBe(true);
        expect(res.error.message).toContain("unexpected server error");
      }
    });

    it("malformed HTTP 200 response triggers AIChatLoadErrorCard with retry", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ conversation: null }),
        })
      );

      const res = await fetchAIConversation("topicId=t1");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        const onRetry = vi.fn();
        const html = renderToStaticMarkup(
          <AIChatLoadErrorCard error={res.error.message} onRetry={onRetry} />
        );
        expect(html).toContain('data-testid="ai-chat-load-error"');
        expect(html).toContain("Failed to load AI conversation");
        expect(html).toContain("Retry loading conversation");
      }
    });
  });

  describe("sendAIMessage & Draft Preservation (Feature 20 & 21)", () => {
    it("returns messages on successful send", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            userMessage: { id: "u1", role: "USER", content: "Hello", createdAt: "2026-11-24" },
            assistantMessage: { id: "a1", role: "ASSISTANT", content: "Hi there!", createdAt: "2026-11-24" },
          }),
        })
      );

      const res = await sendAIMessage("conv-1", "Hello");
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.userMessage.content).toBe("Hello");
        expect(res.assistantMessage.content).toBe("Hi there!");
      }
    });

    it("identifies quota exceeded on 429 AI_QUOTA_EXCEEDED", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          json: async () => ({
            code: "AI_QUOTA_EXCEEDED",
            error: "You've used all of your AI credits for this billing period.",
          }),
        })
      );

      const res = await sendAIMessage("conv-1", "My important prompt");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("quota");
        expect(res.error.isRetryable).toBe(false);
        expect(res.error.message).toContain("AI credit");
      }
    });

    it("identifies rate limit on 429 AI_RATE_LIMITED and allows retry", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          json: async () => ({
            code: "AI_RATE_LIMITED",
            error: "You're sending messages too quickly.",
          }),
        })
      );

      const res = await sendAIMessage("conv-1", "Fast typing prompt");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("rate_limit");
        expect(res.error.isRetryable).toBe(true);
        expect(res.error.message).toContain("quickly");
      }
    });

    it("identifies timeout on 504 and allows retry", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 504,
          json: async () => ({ error: "Gateway Timeout" }),
        })
      );

      const res = await sendAIMessage("conv-1", "Slow prompt");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("timeout");
        expect(res.error.isRetryable).toBe(true);
      }
    });

    it("scrubs internal database error on 500 without leaking stack or columns", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          json: async () => ({
            error: "PrismaClientKnownRequestError: relation \"AIMessage\" does not exist; at Object.create",
          }),
        })
      );

      const res = await sendAIMessage("conv-1", "Prompt causing error");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.message).not.toContain("AIMessage");
        expect(res.error.message).not.toContain("Prisma");
        expect(res.error.message).not.toContain("Object.create");
        expect(res.error.message).toContain("unexpected server error");
      }
    });

    it("handles fetch rejection on network disconnect", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
      );

      const res = await sendAIMessage("conv-1", "Offline prompt");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.category).toBe("network");
        expect(res.error.isRetryable).toBe(true);
        expect(res.error.message).toContain("internet connection");
      }
    });
  });

  describe("Error Cards UI Rendering (Features 19 & 20)", () => {
    it("AIChatLoadErrorCard renders error and retry button", () => {
      const onRetry = vi.fn();
      const html = renderToStaticMarkup(
        <AIChatLoadErrorCard
          error="AI conversation service is temporarily unavailable."
          onRetry={onRetry}
        />
      );

      expect(html).toContain('data-testid="ai-chat-load-error"');
      expect(html).toContain("Failed to load AI conversation");
      expect(html).toContain("AI conversation service is temporarily unavailable.");
      expect(html).toContain("Retry loading conversation");
    });

    it("AIChatSendErrorCard renders retryable error with 'Retry send' button", () => {
      const onRetry = vi.fn();
      const error: ClassifiedError = {
        category: "rate_limit",
        message: "You're sending requests too quickly. Please wait a moment and try again.",
        isRetryable: true,
      };

      const html = renderToStaticMarkup(
        <AIChatSendErrorCard error={error} onRetry={onRetry} />
      );

      expect(html).toContain('data-testid="ai-chat-send-error"');
      expect(html).toContain("Rate limit reached");
      expect(html).toContain("Retry send");
    });

    it("AIChatSendErrorCard omits 'Retry send' button when not retryable", () => {
      const onRetry = vi.fn();
      const error: ClassifiedError = {
        category: "quota",
        message: "You've reached your AI credit limit for this billing period.",
        isRetryable: false,
      };

      const html = renderToStaticMarkup(
        <AIChatSendErrorCard error={error} onRetry={onRetry} />
      );

      expect(html).toContain('data-testid="ai-chat-send-error"');
      expect(html).toContain("Quota exceeded");
      expect(html).not.toContain("Retry send");
    });

    it("AIChatPanel initially renders loader before conversation loads", () => {
      const html = renderToStaticMarkup(
        <AIChatPanel scope={{ topicId: "top-1" }} emptyStateHint="Ask anything" />
      );
      expect(html).toContain("animate-spin");
    });

    it("starter prompt click and failure preserves existing custom draft in textarea", async () => {
      const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
      const prevWindow = (globalThis as any).window;
      const prevDocument = (globalThis as any).document;

      (globalThis as any).window = dom.window;
      (globalThis as any).document = dom.window.document;
      (globalThis as any).HTMLElement = dom.window.HTMLElement;
      (globalThis as any).HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
      dom.window.HTMLElement.prototype.scrollIntoView = () => {};

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: { id: "conv-123", messages: [] },
          }),
        })
      );

      const rootEl = dom.window.document.getElementById("root")!;
      const root = createRoot(rootEl);

      try {
        await act(async () => {
          root.render(<AIChatPanel scope={{ topicId: "top-1" }} emptyStateHint="Ask anything" />);
        });

        const textarea = rootEl.querySelector("textarea") as HTMLTextAreaElement;
        expect(textarea).not.toBeNull();

        // Simulate user typing custom draft into the textarea
        const propKey = Object.keys(textarea).find((k) => k.startsWith("__reactProps"))!;
        await act(async () => {
          (textarea as any)[propKey].onChange({ target: { value: "My custom typed draft" } });
        });

        expect(textarea.value).toBe("My custom typed draft");

        // Next fetch (for sending AI message) fails with 503 provider unavailable
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            json: async () => ({ error: "AI provider temporarily unavailable" }),
          })
        );

        // Click the first starter prompt button
        const buttons = rootEl.querySelectorAll("button");
        const starterBtn = buttons[0] as HTMLButtonElement;
        expect(starterBtn).not.toBeNull();

        await act(async () => {
          starterBtn.click();
        });

        // The user's custom draft must NOT have been erased or overwritten with starter prompt
        expect(textarea.value).toBe("My custom typed draft");
      } finally {
        await act(async () => {
          root.unmount();
        });
        (globalThis as any).window = prevWindow;
        (globalThis as any).document = prevDocument;
      }
    });

    it("normal message send failure restores user typed draft", async () => {
      const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
      const prevWindow = (globalThis as any).window;
      const prevDocument = (globalThis as any).document;

      (globalThis as any).window = dom.window;
      (globalThis as any).document = dom.window.document;
      (globalThis as any).HTMLElement = dom.window.HTMLElement;
      (globalThis as any).HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
      dom.window.HTMLElement.prototype.scrollIntoView = () => {};

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: { id: "conv-123", messages: [] },
          }),
        })
      );

      const rootEl = dom.window.document.getElementById("root")!;
      const root = createRoot(rootEl);

      try {
        await act(async () => {
          root.render(<AIChatPanel scope={{ topicId: "top-1" }} emptyStateHint="Ask anything" />);
        });

        const textarea = rootEl.querySelector("textarea") as HTMLTextAreaElement;
        const propKey = Object.keys(textarea).find((k) => k.startsWith("__reactProps"))!;

        // User enters draft
        await act(async () => {
          (textarea as any)[propKey].onChange({ target: { value: "Draft to send" } });
        });

        expect(textarea.value).toBe("Draft to send");

        // Next fetch fails
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            json: async () => ({ error: "AI provider temporarily unavailable" }),
          })
        );

        // Click the send button (last button)
        const buttons = rootEl.querySelectorAll("button");
        const sendBtn = buttons[buttons.length - 1] as HTMLButtonElement;

        await act(async () => {
          sendBtn.click();
        });

        // After failure, draft is restored in textarea
        expect(textarea.value).toBe("Draft to send");
      } finally {
        await act(async () => {
          root.unmount();
        });
        (globalThis as any).window = prevWindow;
        (globalThis as any).document = prevDocument;
      }
    });
  });
});
