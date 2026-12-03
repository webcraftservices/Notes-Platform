"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Loader2, Send, Sparkles, GraduationCap, AlertCircle, Copy, Check, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { materialSourceHref, materialSourceAriaLabel } from "@/lib/material-link";
import { cn } from "@/lib/utils";
import type { AIMessageSource as AISource } from "@/lib/ai-chat";
import { classifyApiError, classifyFetchError, type ClassifiedError } from "@/lib/safe-error";

interface AIMessage {
  id: string;
  role: "USER" | "ASSISTANT" | "SYSTEM";
  content: string;
  sources?: AISource[] | null;
  createdAt: string;
}

type AIScope =
  | { topicId: string }
  | { chapterId: string }
  | { subjectId: string }
  | { groupId: string }
  | Record<string, never>;

type AIConversationKind = "CHAT" | "TUTOR";

export function scopeToQuery(scope: AIScope, kind: AIConversationKind): string {
  const params = new URLSearchParams(scope as Record<string, string>);
  if (kind !== "CHAT") params.set("kind", kind);
  return params.toString();
}

export async function fetchAIConversation(
  query: string
): Promise<
  | { ok: true; conversation: { id: string; messages: AIMessage[] } }
  | { ok: false; error: ClassifiedError }
> {
  try {
    const r = await fetch(`/api/ai/conversations${query ? `?${query}` : ""}`);
    if (!r.ok) {
      const errorData = await r.json().catch(() => null);
      const classified = classifyApiError(r.status, errorData);
      return { ok: false, error: classified };
    }
    const d = await r.json();
    if (!d || !d.conversation) return { ok: false, error: classifyApiError(500) };
    return { ok: true, conversation: d.conversation };
  } catch (err) {
    const classified = classifyFetchError(err);
    return { ok: false, error: classified };
  }
}

export async function sendAIMessage(
  conversationId: string,
  content: string
): Promise<
  | { ok: true; userMessage: AIMessage; assistantMessage: AIMessage }
  | { ok: false; error: ClassifiedError; errorData?: Record<string, unknown> | null; status?: number }
> {
  try {
    const res = await fetch(`/api/ai/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });

    if (!res.ok) {
      const errorData = await res.json().catch(() => null);
      const classified = classifyApiError(res.status, errorData);
      return { ok: false, error: classified, errorData, status: res.status };
    }

    const { userMessage, assistantMessage } = await res.json();
    return { ok: true, userMessage, assistantMessage };
  } catch (err) {
    const classified = classifyFetchError(err);
    return { ok: false, error: classified };
  }
}

export function AIChatLoadErrorCard({
  error,
  onRetry,
  isRetrying,
}: {
  error: string;
  onRetry: () => void;
  isRetrying?: boolean;
}) {
  return (
    <div
      data-testid="ai-chat-load-error"
      className="rounded-xl border border-line/80 bg-paper-raised/60 p-8 text-center shadow-subtle dark:border-line-dark/80 dark:bg-graphite-900/60 my-6"
    >
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-signal-danger/10 text-signal-danger dark:bg-signal-danger/20">
        <AlertCircle className="h-5 w-5" />
      </div>
      <h3 className="mt-3 font-display text-base font-semibold text-ink dark:text-white">
        Failed to load AI conversation
      </h3>
      <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted dark:text-white/60">
        {error}
      </p>
      <Button
        variant="secondary"
        className="mt-4 gap-2"
        onClick={onRetry}
        loading={isRetrying}
      >
        <RotateCcw className="h-3.5 w-3.5" />
        Retry loading conversation
      </Button>
    </div>
  );
}

export function AIChatSendErrorCard({
  error,
  onRetry,
  isSending,
}: {
  error: ClassifiedError;
  onRetry?: () => void;
  isSending?: boolean;
}) {
  return (
    <div
      data-testid="ai-chat-send-error"
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-signal-danger/30 bg-signal-danger/5 px-4 py-3 text-sm text-ink dark:text-white"
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-signal-danger" />
        <div>
          <p className="font-semibold text-signal-danger">
            {error.category === "rate_limit"
              ? "Rate limit reached"
              : error.category === "quota"
              ? "Quota exceeded"
              : error.category === "timeout"
              ? "Request timed out"
              : error.category === "provider_unavailable"
              ? "AI service unavailable"
              : "Message failed to send"}
          </p>
          <p className="mt-0.5 text-xs text-ink-muted dark:text-white/60">
            {error.message}
          </p>
        </div>
      </div>
      {onRetry && error.isRetryable && (
        <Button
          size="sm"
          variant="secondary"
          onClick={onRetry}
          disabled={isSending}
          className="gap-1.5 text-xs shrink-0"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Retry send
        </Button>
      )}
    </div>
  );
}

const STARTER_PROMPTS = [
  "Summarize the key concepts covered in this topic.",
  "What are the most common exam questions from this material?",
  "Explain the core terminology with intuitive real-world examples.",
];

export function AIChatPanel({
  scope,
  emptyStateHint,
  kind = "CHAT",
}: {
  scope: AIScope;
  emptyStateHint: string;
  kind?: AIConversationKind;
}) {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AIMessage[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isRetryingLoad, setIsRetryingLoad] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<ClassifiedError | null>(null);
  const [lastFailedMessage, setLastFailedMessage] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [blockedError, setBlockedError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const isTutor = kind === "TUTOR";

  const query = scopeToQuery(scope, kind);

  const loadConversation = useCallback(async () => {
    setLoadError(null);
    try {
      const result = await fetchAIConversation(query);
      if (!result.ok) {
        setLoadError(result.error.message);
        toast.error(result.error.message);
        return;
      }
      setConversationId(result.conversation.id);
      setMessages(result.conversation.messages);
    } catch (err) {
      setLoadError("Unable to load conversation. Please try again.");
    }
  }, [query]);

  useEffect(() => {
    void loadConversation();
  }, [loadConversation]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  function handleCopy(id: string, text: string) {
    void navigator.clipboard.writeText(text);
    setCopiedId(id);
    toast.success("Copied to clipboard");
    setTimeout(() => setCopiedId(null), 2000);
  }

  async function handleSend(customText?: string) {
    const content = (customText ?? draft).trim();
    if (!content || !conversationId || sending) return;

    setSending(true);
    setSendError(null);
    setConfigError(null);
    setLimitError(null);
    setBlockedError(null);

    const optimisticId = `optimistic-${Date.now()}`;
    setMessages((prev) => [
      ...(prev ?? []),
      { id: optimisticId, role: "USER", content, createdAt: new Date().toISOString() },
    ]);
    if (!customText) {
      setDraft("");
    }

    const result = await sendAIMessage(conversationId, content);

    if (!result.ok) {
      // Feature 20: Restore draft content so user prompt is never lost on failure
      if (!customText) {
        setDraft(content);
      }
      setLastFailedMessage(content);
      setSendError(result.error);

      if (
        result.error.category === "provider_unavailable" ||
        (result.status === 400 && (result.errorData as any)?.code === "SERVICE_NOT_CONFIGURED")
      ) {
        setConfigError(result.error.message);
      } else if (result.error.category === "quota" || result.error.category === "rate_limit") {
        setLimitError(result.error.message);
      } else if (
        result.error.category === "forbidden" ||
        result.status === 403 ||
        result.status === 409
      ) {
        setBlockedError(result.error.message);
      }

      toast.error(result.error.message);
      setMessages((prev) => (prev ?? []).filter((m) => m.id !== optimisticId));
    } else {
      setMessages((prev) => [
        ...(prev ?? []).filter((m) => m.id !== optimisticId),
        result.userMessage,
        result.assistantMessage,
      ]);
      setLastFailedMessage(null);
      setSendError(null);
    }
    setSending(false);
  }

  if (loadError && messages === null) {
    return (
      <AIChatLoadErrorCard
        error={loadError}
        onRetry={() => {
          setIsRetryingLoad(true);
          void loadConversation().finally(() => setIsRetryingLoad(false));
        }}
        isRetrying={isRetryingLoad}
      />
    );
  }

  if (messages === null) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-5 w-5 animate-spin text-ink-faint" />
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-[480px] justify-between">
      {/* Empty State & Starter Prompts */}
      {messages.length === 0 && !configError && (
        <div className="space-y-6 py-6">
          <EmptyState
            icon={isTutor ? GraduationCap : Sparkles}
            title={isTutor ? "Ask your AI Tutor" : "Ask AI Copilot"}
            description={emptyStateHint}
          />
          <div className="space-y-2">
            <p className="text-center font-mono text-[11px] font-medium uppercase tracking-wider text-ink-faint dark:text-white/40">
              Suggested Questions
            </p>
            <div className="flex flex-col gap-2 max-w-md mx-auto">
              {STARTER_PROMPTS.map((prompt, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => void handleSend(prompt)}
                  className="rounded-lg border border-line/80 bg-paper-raised/80 px-3.5 py-2.5 text-left text-xs text-ink hover:border-accent hover:bg-accent-soft/20 dark:border-line-dark/80 dark:bg-graphite-900/80 dark:text-white/80 dark:hover:border-accent/40 transition-colors"
                >
                  &ldquo;{prompt}&rdquo;
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Messages Stream */}
      {messages.length > 0 && (
        <div className="space-y-4 pb-4 overflow-y-auto max-h-[60vh] pr-1">
          {messages.map((message) => {
            const isUser = message.role === "USER";
            return (
              <div
                key={message.id}
                className={cn("flex gap-3", isUser ? "justify-end" : "justify-start")}
              >
                {!isUser && (
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-strong dark:bg-accent-soft/20 text-xs font-semibold">
                    {isTutor ? <GraduationCap className="h-4 w-4" /> : <Sparkles className="h-3.5 w-3.5" />}
                  </div>
                )}

                <div
                  className={cn(
                    "group relative max-w-[85%] rounded-xl px-4 py-3 text-sm leading-relaxed transition-all",
                    isUser
                      ? "rounded-tr-xs bg-ink text-paper shadow-sm dark:bg-white dark:text-graphite-950 font-medium"
                      : "rounded-tl-xs border border-line/80 bg-paper-raised text-ink shadow-subtle dark:border-line-dark/80 dark:bg-graphite-900 dark:text-white/90"
                  )}
                >
                  <p className="whitespace-pre-wrap">{message.content}</p>

                  {/* Sources Footnote */}
                  {message.sources && message.sources.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-line/60 pt-2.5 dark:border-line-dark/60">
                      <span className="font-mono text-[10px] text-ink-faint dark:text-white/40 mr-1">
                        Sources:
                      </span>
                      {message.sources.map((source, i) => (
                        <Link
                          key={i}
                          href={materialSourceHref(source)}
                          aria-label={materialSourceAriaLabel(source)}
                          className="rounded-sm transition-colors hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong dark:hover:bg-graphite-800"
                        >
                          <Badge variant="muted" className="cursor-pointer hover:border-accent/40">
                            {source.label}
                          </Badge>
                        </Link>
                      ))}
                    </div>
                  )}

                  {/* Copy Button for Assistant responses */}
                  {!isUser && (
                    <button
                      type="button"
                      onClick={() => handleCopy(message.id, message.content)}
                      className="absolute right-2 top-2 rounded-sm p-1 text-ink-faint opacity-0 group-hover:opacity-100 transition-opacity hover:bg-paper hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white"
                      title="Copy response"
                    >
                      {copiedId === message.id ? (
                        <Check className="h-3.5 w-3.5 text-signal-success" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>
      )}

      {/* Send Error Callout with Inline Retry */}
      {sendError && (
        <AIChatSendErrorCard
          error={sendError}
          onRetry={lastFailedMessage ? () => void handleSend(lastFailedMessage) : undefined}
          isSending={sending}
        />
      )}

      {/* Error Callouts */}
      {configError && !sendError && (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-signal-info/30 bg-signal-info/5 px-4 py-3 text-sm text-ink dark:text-white">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-signal-info" />
          <div>
            <p className="font-semibold">{isTutor ? "AI Tutor isn't configured yet" : "AI chat isn't configured yet"}</p>
            <p className="mt-0.5 text-xs text-ink-muted dark:text-white/50">{configError}</p>
          </div>
        </div>
      )}

      {blockedError && !sendError && (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm text-ink dark:text-white">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div>
            <p className="font-semibold">{isTutor ? "AI Tutor can't answer that right now" : "Can't send that right now"}</p>
            <p className="mt-0.5 text-xs text-ink-muted dark:text-white/50">{blockedError}</p>
          </div>
        </div>
      )}

      {limitError && !sendError && (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm text-ink dark:text-white">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div>
            <p className="font-semibold">Rate limit reached</p>
            <p className="mt-0.5 text-xs text-ink-muted dark:text-white/50">{limitError}</p>
          </div>
        </div>
      )}

      {/* Input Composer */}
      <div className="sticky bottom-0 border-t border-line/80 bg-paper pt-3 dark:border-line-dark/80 dark:bg-graphite-950">
        <div className="relative flex items-end gap-2 rounded-xl border border-line/80 bg-paper-raised p-2 shadow-subtle focus-within:border-accent dark:border-line-dark/80 dark:bg-graphite-900">
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={isTutor ? "Ask your tutor to explain or quiz you…" : "Ask AI a question or request a summary…"}
            rows={2}
            disabled={sending}
            className="resize-none border-0 bg-transparent p-1.5 text-sm shadow-none focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent"
          />
          <Button
            size="sm"
            onClick={() => void handleSend()}
            loading={sending}
            disabled={!draft.trim() || sending}
            className="h-8 px-3 rounded-lg shrink-0"
          >
            <Send className="h-3.5 w-3.5 mr-1" />
            Send
          </Button>
        </div>
        <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-ink-faint dark:text-white/30 font-mono">
          <span>Press Enter to send, Shift+Enter for new line</span>
          <span>{draft.length} characters</span>
        </div>
      </div>
    </div>
  );
}
