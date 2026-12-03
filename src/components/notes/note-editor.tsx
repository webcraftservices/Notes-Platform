"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { nanoid } from "nanoid";
import { Plus, Loader2, ExternalLink, RefreshCw, AlertTriangle, AlertCircle, RotateCcw } from "lucide-react";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, arrayMove } from "@dnd-kit/sortable";
import { NoteBlockCard, type LocalBlock } from "@/components/notes/note-block-card";
import { SaveStatusIndicator } from "@/components/notes/save-status-indicator";
import { VersionHistoryDialog } from "@/components/notes/version-history-dialog";
import { Button } from "@/components/ui/button";
import { EMPTY_TIPTAP_DOC } from "@/lib/note-block-style";
import { toSafeHttpUrl } from "@/lib/safe-url";
import { classifyApiError, classifyFetchError } from "@/lib/safe-error";

type SaveStatus = "idle" | "saving" | "saved" | "error";

interface ApiBlock {
  id: string;
  kind: string;
  heading: string | null;
  content: unknown;
  order: number;
  metadata?: Record<string, unknown> | null;
}

interface NoteGoogleDocRefClient {
  provider: "google_docs";
  documentId: string;
  webViewLink: string | null;
  revisionId: string | null;
  modifiedTime: string | null;
  lastSyncedAt: string;
  syncStatus: "SYNCED" | "CONFLICT" | "ERROR" | "REMOTE_DELETED";
  lastSyncError: string | null;
}

function toLocal(blocks: ApiBlock[]): LocalBlock[] {
  return blocks
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((b) => ({
      id: b.id,
      kind: b.kind,
      heading: b.heading,
      content: (b.content ?? EMPTY_TIPTAP_DOC) as Record<string, unknown>,
      order: b.order,
      metadata: b.metadata ?? null,
    }));
}

export async function fetchTopicNote(
  topicId: string
): Promise<
  | { ok: true; note: { id: string; blocks: ApiBlock[]; externalRef?: unknown } }
  | { ok: false; error: import("@/lib/safe-error").ClassifiedError }
> {
  try {
    const r = await fetch(`/api/topics/${topicId}/note`);
    if (!r.ok) {
      const errorData = await r.json().catch(() => null);
      const classified = classifyApiError(r.status, errorData);
      return { ok: false, error: classified };
    }
    const d = await r.json();
    if (!d || !d.note) return { ok: false, error: classifyApiError(500) };
    return { ok: true, note: d.note };
  } catch (err) {
    const classified = classifyFetchError(err);
    return { ok: false, error: classified };
  }
}

export function NoteEditorErrorCard({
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
      data-testid="note-editor-error"
      className="rounded-xl border border-line/80 bg-paper-raised/60 p-8 text-center shadow-subtle dark:border-line-dark/80 dark:bg-graphite-900/60 my-6"
    >
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-signal-danger/10 text-signal-danger dark:bg-signal-danger/20">
        <AlertCircle className="h-5 w-5" />
      </div>
      <h3 className="mt-3 font-display text-base font-semibold text-ink dark:text-white">
        Couldn&apos;t load topic notes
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
        Retry loading notes
      </Button>
    </div>
  );
}

export function NoteEditor({ topicId }: { topicId: string }) {
  const [noteId, setNoteId] = useState<string | null>(null);
  const [blocks, setBlocks] = useState<LocalBlock[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [googleRef, setGoogleRef] = useState<NoteGoogleDocRefClient | null>(null);
  const [googleSyncing, setGoogleSyncing] = useState(false);
  const blocksRef = useRef<LocalBlock[]>([]);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const loadTopicNote = useCallback(async () => {
    setLoadError(null);
    try {
      const result = await fetchTopicNote(topicId);
      if (!result.ok) {
        setLoadError(result.error.message);
        toast.error(result.error.message);
        return;
      }
      setNoteId(result.note.id);
      const local = toLocal(result.note.blocks);
      setBlocks(local);
      blocksRef.current = local;
      if ((result.note.externalRef as any)?.provider === "google_docs") {
        setGoogleRef(result.note.externalRef as NoteGoogleDocRefClient);
      } else {
        setGoogleRef(null);
      }
    } catch (err) {
      setLoadError("Unable to load topic notes. Please try again.");
    }
  }, [topicId]);

  useEffect(() => {
    void loadTopicNote();
  }, [loadTopicNote]);

  const performSave = useCallback(
    async (explicit = false) => {
      if (!noteId) return;
      setSaveStatus("saving");
      try {
        const res = await fetch(`/api/notes/${noteId}/blocks`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blocks: blocksRef.current, explicit }),
        });
        if (!res.ok) {
          setSaveStatus("error");
          return;
        }
        const { blocks: saved } = await res.json();
        const local = toLocal(saved);
        setBlocks(local);
        blocksRef.current = local;
        setSaveStatus("saved");
      } catch {
        setSaveStatus("error");
      }
    },
    [noteId]
  );

  async function handleGoogleSync(options?: {
    direction?: "auto" | "push" | "pull";
    forceResolution?: "keep_local" | "accept_remote";
  }) {
    if (!noteId) return;
    setGoogleSyncing(true);
    try {
      // Flush any pending local edits before exporting/syncing.
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
        await performSave(false);
      }

      const res = await fetch(`/api/notes/${noteId}/google-sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options ?? { direction: "auto" }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 409 && data?.status === "conflict") {
        setGoogleRef(data.externalRef ?? null);
        toast.warning(
          "Sync conflict detected: both Zenote and Google Docs changed. Choose which version to keep."
        );
        return;
      }

      if (!res.ok) {
        toast.error(data?.error ?? "Google Docs synchronization failed.");
        return;
      }

      setGoogleRef(data.externalRef ?? null);
      if (data.status === "exported") {
        toast.success("Note exported to Google Docs");
      } else if (data.status === "pushed") {
        toast.success("Changes pushed to Google Docs");
      } else if (data.status === "pulled") {
        toast.success("Updated from Google Docs");
        await loadTopicNote();
      } else if (data.status === "unchanged") {
        toast.success("Google Doc is already up to date");
      } else if (data.status === "remote_deleted") {
        toast.error("The linked Google Doc was deleted in Google Drive.");
      }
    } finally {
      setGoogleSyncing(false);
    }
  }

  const scheduleSave = useCallback(() => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(() => performSave(false), 800);
  }, [performSave]);

  function updateBlocks(updater: (prev: LocalBlock[]) => LocalBlock[]) {
    setBlocks((prev) => {
      const next = updater(prev ?? []);
      blocksRef.current = next;
      return next;
    });
    scheduleSave();
  }

  function handleBlockChange(id: string, patch: Partial<LocalBlock>) {
    updateBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, ...patch } : b)));
  }

  function handleDeleteBlock(id: string) {
    updateBlocks((prev) => prev.filter((b) => b.id !== id).map((b, i) => ({ ...b, order: i })));
  }

  function handleAddBlock() {
    updateBlocks((prev) => [
      ...prev,
      {
        id: `tmp-${nanoid(12)}`,
        kind: "CUSTOM",
        heading: "",
        content: EMPTY_TIPTAP_DOC,
        order: prev.length,
      },
    ]);
  }

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    updateBlocks((prev) => {
      const oldIndex = prev.findIndex((b) => b.id === active.id);
      const newIndex = prev.findIndex((b) => b.id === over.id);
      if (oldIndex === -1 || newIndex === -1) return prev;
      return arrayMove(prev, oldIndex, newIndex).map((b, i) => ({ ...b, order: i }));
    });
  }

  function handleRestore(restored: LocalBlock[]) {
    setBlocks(restored);
    blocksRef.current = restored;
    setSaveStatus("saved");
  }

  if (loadError && (!noteId || blocks === null)) {
    return (
      <NoteEditorErrorCard
        error={loadError}
        onRetry={() => {
          setIsRetrying(true);
          void loadTopicNote().finally(() => setIsRetrying(false));
        }}
        isRetrying={isRetrying}
      />
    );
  }

  if (!noteId || blocks === null) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-5 w-5 animate-spin text-ink-faint" />
      </div>
    );
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <SaveStatusIndicator status={saveStatus} />
        <div className="flex flex-wrap items-center gap-3">
          {(() => {
            const safeGoogleLink = toSafeHttpUrl(googleRef?.webViewLink);
            return safeGoogleLink ? (
              <a
                href={safeGoogleLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
              >
                Open in Google Docs
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : null;
          })()}
          <Button
            variant="secondary"
            className="px-2.5 py-1 text-xs"
            loading={googleSyncing}
            onClick={() => handleGoogleSync({ direction: "auto" })}
          >
            <RefreshCw className="h-3 w-3" />
            {googleRef ? "Sync with Google Docs" : "Export to Google Docs"}
          </Button>
          <VersionHistoryDialog noteId={noteId} onRestore={handleRestore} />
          <button
            onClick={() => performSave(true)}
            className="text-xs font-medium text-ink-muted hover:text-ink dark:text-white/50 dark:hover:text-white"
          >
            Save version now
          </button>
        </div>
      </div>

      {googleRef?.syncStatus === "CONFLICT" && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {googleRef.lastSyncError ??
                "Both this Zenote note and the linked Google Doc were modified since the last sync."}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-xs"
              loading={googleSyncing}
              onClick={() => handleGoogleSync({ forceResolution: "keep_local" })}
            >
              Keep Zenote version
            </Button>
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-xs"
              loading={googleSyncing}
              onClick={() => handleGoogleSync({ forceResolution: "accept_remote" })}
            >
              Accept Google Doc version
            </Button>
          </div>
        </div>
      )}

      {blocks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line/80 bg-paper-raised/40 p-10 text-center dark:border-line-dark/80 dark:bg-graphite-900/40">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-accent-soft text-accent-strong">
            <Plus className="h-5 w-5" />
          </div>
          <h3 className="mt-3 font-display text-base font-semibold text-ink dark:text-white">
            Topic note canvas is empty
          </h3>
          <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted dark:text-white/50">
            Add your first structured block to record key concepts, formulas, or generate comprehensive notes from your course materials.
          </p>
          <Button variant="secondary" className="mt-4" onClick={handleAddBlock}>
            <Plus className="h-4 w-4 mr-1.5" />
            Add first section
          </Button>
        </div>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={blocks.map((b) => b.id)} strategy={verticalListSortingStrategy}>
            <div className="space-y-3">
              {blocks.map((block) => (
                <NoteBlockCard
                  key={block.id}
                  block={block}
                  onChange={handleBlockChange}
                  onDelete={handleDeleteBlock}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      )}

      {blocks.length > 0 && (
        <Button variant="secondary" className="mt-4 w-full justify-center border-dashed py-3 hover:border-accent hover:text-accent-strong" onClick={handleAddBlock}>
          <Plus className="h-4 w-4 mr-1.5" />
          Add section
        </Button>
      )}
    </div>
  );
}
