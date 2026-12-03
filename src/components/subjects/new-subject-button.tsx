"use client";

import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useUIStore } from "@/lib/stores/ui-store";

export function NewSubjectButton({
  children,
  className,
  variant = "primary",
  size = "md",
}: {
  children?: React.ReactNode;
  className?: string;
  variant?: "primary" | "secondary" | "ghost" | "outline" | "danger" | "accent";
  size?: "sm" | "md" | "lg" | "icon";
} = {}) {
  const setOpen = useUIStore((s) => s.setCreateSubjectOpen);
  return (
    <Button onClick={() => setOpen(true)} className={className} variant={variant} size={size}>
      {children ?? (
        <>
          <Plus className="h-4 w-4" />
          New Subject
        </>
      )}
    </Button>
  );
}
