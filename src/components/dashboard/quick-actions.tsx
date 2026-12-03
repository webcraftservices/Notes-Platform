"use client";

import Link from "next/link";
import { Sparkles, BookOpen, FolderUp, Mic, Users } from "lucide-react";
import { useUIStore } from "@/lib/stores/ui-store";
import { UploadMaterialDialog } from "@/components/materials/upload-material-dialog";

export function QuickActions() {
  const setCreateSubjectOpen = useUIStore((s) => s.setCreateSubjectOpen);
  const setCreateGroupOpen = useUIStore((s) => s.setCreateGroupOpen);

  return (
    <div data-testid="quick-actions" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {/* 1. New Subject */}
      <button
        onClick={() => setCreateSubjectOpen(true)}
        className="group card flex flex-col items-start p-4 text-left transition-all duration-150 hover:border-accent/40 hover:shadow-panel hover:-translate-y-0.5 active:translate-y-0"
      >
        <div className="flex h-9 w-9 items-center justify-center rounded-md bg-accent-soft text-accent-strong transition-transform group-hover:scale-105">
          <BookOpen className="h-4 w-4" />
        </div>
        <span className="mt-3 block font-display text-sm font-semibold text-ink dark:text-white">
          New Subject
        </span>
        <span className="mt-0.5 text-[11px] text-ink-muted dark:text-white/50 leading-tight">
          Curriculum &amp; chapters
        </span>
      </button>

      {/* 2. Upload Material */}
      <UploadMaterialDialog
        scope={{}}
        label="Upload Material"
        trigger={
          <button className="group card flex flex-col items-start p-4 text-left transition-all duration-150 hover:border-signal-info/40 hover:shadow-panel hover:-translate-y-0.5 active:translate-y-0">
            <div className="flex h-9 w-9 items-center justify-center rounded-md bg-signal-info/10 text-signal-info transition-transform group-hover:scale-105">
              <FolderUp className="h-4 w-4" />
            </div>
            <span className="mt-3 block font-display text-sm font-semibold text-ink dark:text-white">
              Upload Material
            </span>
            <span className="mt-0.5 text-[11px] text-ink-muted dark:text-white/50 leading-tight">
              PDF, slides, documents
            </span>
          </button>
        }
      />

      {/* 3. Record Lecture */}
      <UploadMaterialDialog
        scope={{}}
        label="Record Lecture"
        defaultTab="record"
        trigger={
          <button className="group card flex flex-col items-start p-4 text-left transition-all duration-150 hover:border-signal-danger/40 hover:shadow-panel hover:-translate-y-0.5 active:translate-y-0">
            <div className="flex h-9 w-9 items-center justify-center rounded-md bg-signal-danger/10 text-signal-danger transition-transform group-hover:scale-105">
              <Mic className="h-4 w-4" />
            </div>
            <span className="mt-3 block font-display text-sm font-semibold text-ink dark:text-white">
              Record Lecture
            </span>
            <span className="mt-0.5 text-[11px] text-ink-muted dark:text-white/50 leading-tight">
              Audio &amp; live transcript
            </span>
          </button>
        }
      />

      {/* 4. Ask AI */}
      <Link
        href="/assistant"
        className="group card flex flex-col items-start p-4 text-left transition-all duration-150 hover:border-purple-500/40 hover:shadow-panel hover:-translate-y-0.5 active:translate-y-0"
      >
        <div className="flex h-9 w-9 items-center justify-center rounded-md bg-purple-500/10 text-purple-600 dark:text-purple-400 transition-transform group-hover:scale-105">
          <Sparkles className="h-4 w-4" />
        </div>
        <span className="mt-3 block font-display text-sm font-semibold text-ink dark:text-white">
          Ask AI Copilot
        </span>
        <span className="mt-0.5 text-[11px] text-ink-muted dark:text-white/50 leading-tight">
          Search &amp; synthesize
        </span>
      </Link>

      {/* 5. New Group */}
      <button
        onClick={() => setCreateGroupOpen(true)}
        className="group card flex flex-col items-start p-4 text-left transition-all duration-150 hover:border-signal-success/40 hover:shadow-panel hover:-translate-y-0.5 active:translate-y-0"
      >
        <div className="flex h-9 w-9 items-center justify-center rounded-md bg-signal-success/10 text-signal-success transition-transform group-hover:scale-105">
          <Users className="h-4 w-4" />
        </div>
        <span className="mt-3 block font-display text-sm font-semibold text-ink dark:text-white">
          Study Group
        </span>
        <span className="mt-0.5 text-[11px] text-ink-muted dark:text-white/50 leading-tight">
          Collaborate &amp; share
        </span>
      </button>
    </div>
  );
}
