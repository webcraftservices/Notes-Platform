"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";

export function TextViewer({ src }: { src: string }) {
  const [content, setContent] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setErrorMessage(null);

    fetch(src)
      .then((res) => {
        if (!res.ok) {
          throw new Error(
            res.status === 404
              ? "This file could not be found in storage. It may need to be re-uploaded."
              : `Couldn't load this file's content (HTTP ${res.status}).`
          );
        }
        return res.text();
      })
      .then((text) => {
        if (!cancelled) setContent(text);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(
            err instanceof Error ? err.message : "Couldn't load this file's content."
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [src]);

  if (errorMessage) {
    return <p className="text-sm text-signal-danger">{errorMessage}</p>;
  }

  if (content === null) {
    return (
      <div className="card flex items-center justify-center py-16">
        <Loader2 className="h-5 w-5 animate-spin text-ink-faint" />
      </div>
    );
  }

  return (
    <div className="card max-h-[75vh] overflow-auto p-6">
      <pre className="whitespace-pre-wrap break-words font-mono text-[13px] leading-relaxed text-ink dark:text-white/90">
        {content}
      </pre>
    </div>
  );
}
