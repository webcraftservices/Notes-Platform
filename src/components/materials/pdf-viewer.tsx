"use client";

import { useState } from "react";
import { FileText, ExternalLink, Download, Maximize2, Minimize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export function PdfViewer({ src, title, page }: { src: string; title: string; page?: number }) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const href = page != null && page > 0 ? `${src}#page=${Math.floor(page)}` : src;

  return (
    <div
      className={cn(
        "card flex flex-col overflow-hidden transition-all duration-200",
        isFullscreen ? "fixed inset-0 z-50 rounded-none bg-paper dark:bg-graphite-950" : "h-[85vh] w-full"
      )}
    >
      {/* Viewer Header Toolbar */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-line/80 bg-paper-raised/90 px-4 backdrop-blur-xs dark:border-line-dark/80 dark:bg-graphite-900/90">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="h-4 w-4 shrink-0 text-signal-danger" />
          <span className="truncate font-display text-sm font-semibold text-ink dark:text-white">
            {title}
          </span>
          {page != null && page > 0 && (
            <Badge variant="accent" className="shrink-0 text-[10px]">
              Page {Math.floor(page)}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-paper hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800 dark:hover:text-white transition-colors"
            title="Open in new window"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Open raw</span>
          </a>

          <a
            href={src}
            download={title}
            className="inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-paper hover:text-ink dark:text-white/60 dark:hover:bg-graphite-800 dark:hover:text-white transition-colors"
            title="Download document"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Download</span>
          </a>

          <button
            type="button"
            onClick={() => setIsFullscreen(!isFullscreen)}
            className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-faint hover:bg-paper hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white transition-colors"
            title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
            aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
          >
            {isFullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Mobile Notice Bar */}
      <div className="border-b border-line/40 bg-accent-soft/20 px-4 py-1 text-center text-[11px] text-ink-muted sm:hidden dark:border-line-dark/40 dark:text-white/50">
        Mobile device detected. Tap &apos;Open raw&apos; above if inline viewer does not render.
      </div>

      {/* Frame Container */}
      <div className="relative flex-1 bg-paper/60 dark:bg-graphite-950">
        <iframe
          src={href}
          title={title}
          className="h-full w-full border-0"
        />
      </div>
    </div>
  );
}
