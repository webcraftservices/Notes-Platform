"use client";

import { ChevronDown, Check } from "lucide-react";
import { NOTE_BLOCK_KIND_LABELS, NOTE_BLOCK_KIND_ORDER } from "@/lib/note-block-style";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export function BlockKindSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const currentLabel = NOTE_BLOCK_KIND_LABELS[value] ?? value;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="group inline-flex items-center gap-1 rounded-sm border border-accent/20 bg-accent-soft/40 px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-wider text-accent-strong transition-colors hover:bg-accent-soft dark:bg-accent-soft/20 dark:hover:bg-accent-soft/30 focus:outline-none">
        <span>{currentLabel}</span>
        <ChevronDown className="h-3 w-3 opacity-60 transition-transform group-data-[state=open]:rotate-180" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        {NOTE_BLOCK_KIND_ORDER.map((kind) => {
          const isSelected = kind === value;
          return (
            <DropdownMenuItem
              key={kind}
              onSelect={() => onChange(kind)}
              className={cn(
                "flex items-center justify-between font-mono text-xs uppercase tracking-wider",
                isSelected && "font-bold text-accent-strong dark:text-accent"
              )}
            >
              <span>{NOTE_BLOCK_KIND_LABELS[kind]}</span>
              {isSelected && <Check className="h-3.5 w-3.5" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
