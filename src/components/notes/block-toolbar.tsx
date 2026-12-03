"use client";

import { useState, useRef, useEffect } from "react";
import type { Editor } from "@tiptap/react";
import {
  Bold,
  Italic,
  Strikethrough,
  Code,
  List,
  ListOrdered,
  Quote,
  Link2,
  Heading2,
  ExternalLink,
  Unlink,
  Check,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";

export function BlockToolbar({ editor }: { editor: Editor }) {
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (linkPopoverOpen) {
      const currentUrl = (editor.getAttributes("link").href as string) || "";
      setLinkUrl(currentUrl);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [linkPopoverOpen, editor]);

  function handleSaveLink() {
    const trimmed = linkUrl.trim();
    if (!trimmed) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    } else {
      const validUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      editor.chain().focus().extendMarkRange("link").setLink({ href: validUrl }).run();
    }
    setLinkPopoverOpen(false);
  }

  function handleRemoveLink() {
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
    setLinkPopoverOpen(false);
  }

  const buttons = [
    {
      icon: Bold,
      label: "Bold (⌘B)",
      active: editor.isActive("bold"),
      onClick: () => editor.chain().focus().toggleBold().run(),
    },
    {
      icon: Italic,
      label: "Italic (⌘I)",
      active: editor.isActive("italic"),
      onClick: () => editor.chain().focus().toggleItalic().run(),
    },
    {
      icon: Strikethrough,
      label: "Strikethrough",
      active: editor.isActive("strike"),
      onClick: () => editor.chain().focus().toggleStrike().run(),
    },
    {
      icon: Code,
      label: "Inline code",
      active: editor.isActive("code"),
      onClick: () => editor.chain().focus().toggleCode().run(),
    },
    {
      icon: Heading2,
      label: "Subheading",
      active: editor.isActive("heading", { level: 3 }),
      onClick: () => editor.chain().focus().toggleHeading({ level: 3 }).run(),
    },
    {
      icon: List,
      label: "Bulleted list",
      active: editor.isActive("bulletList"),
      onClick: () => editor.chain().focus().toggleBulletList().run(),
    },
    {
      icon: ListOrdered,
      label: "Numbered list",
      active: editor.isActive("orderedList"),
      onClick: () => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      icon: Quote,
      label: "Blockquote",
      active: editor.isActive("blockquote"),
      onClick: () => editor.chain().focus().toggleBlockquote().run(),
    },
  ];

  return (
    <div className="relative flex items-center gap-0.5 rounded-md border border-line/60 bg-paper/90 px-1 py-0.5 shadow-xs backdrop-blur-xs transition-opacity duration-150 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 dark:border-line-dark/60 dark:bg-graphite-900/90">
      {buttons.map((btn) => (
        <button
          key={btn.label}
          type="button"
          title={btn.label}
          onClick={btn.onClick}
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded-sm text-ink-faint transition-colors hover:bg-paper-raised hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white",
            btn.active && "bg-accent-soft text-accent-strong hover:bg-accent-soft dark:bg-accent-soft/20 dark:text-accent"
          )}
        >
          <btn.icon className="h-3.5 w-3.5" />
        </button>
      ))}

      {/* Inline Link Popover Trigger */}
      <div className="relative">
        <button
          type="button"
          title="Add / Edit Link (⌘K)"
          onClick={() => setLinkPopoverOpen(!linkPopoverOpen)}
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded-sm text-ink-faint transition-colors hover:bg-paper-raised hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white",
            (editor.isActive("link") || linkPopoverOpen) &&
              "bg-accent-soft text-accent-strong hover:bg-accent-soft dark:bg-accent-soft/20 dark:text-accent"
          )}
        >
          <Link2 className="h-3.5 w-3.5" />
        </button>

        {linkPopoverOpen && (
          <div className="absolute right-0 top-full z-50 mt-1.5 flex w-72 flex-col gap-2 rounded-lg border border-line bg-paper-raised p-2.5 shadow-panel dark:border-line-dark dark:bg-graphite-900">
            <div className="flex items-center gap-1.5">
              <input
                ref={inputRef}
                type="url"
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSaveLink();
                  } else if (e.key === "Escape") {
                    setLinkPopoverOpen(false);
                  }
                }}
                placeholder="https://example.com"
                className="h-8 flex-1 rounded-sm border border-line bg-paper px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none dark:border-line-dark dark:bg-graphite-800 dark:text-white"
              />
              <button
                type="button"
                onClick={handleSaveLink}
                className="flex h-8 w-8 items-center justify-center rounded-sm bg-ink text-paper hover:bg-ink/90 dark:bg-white dark:text-graphite-950"
                title="Apply link"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setLinkPopoverOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-sm text-ink-faint hover:bg-paper hover:text-ink dark:hover:bg-graphite-800 dark:hover:text-white"
                title="Cancel"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {editor.isActive("link") && (
              <div className="flex items-center justify-between border-t border-line/60 pt-2 text-xs dark:border-line-dark/60">
                <a
                  href={editor.getAttributes("link").href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-ink-muted hover:text-ink hover:underline dark:text-white/60 dark:hover:text-white"
                >
                  <ExternalLink className="h-3 w-3" />
                  Open link
                </a>
                <button
                  type="button"
                  onClick={handleRemoveLink}
                  className="flex items-center gap-1 text-signal-danger hover:underline"
                >
                  <Unlink className="h-3 w-3" />
                  Remove
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
