import React from "react";
(globalThis as any).React = React;
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Breadcrumbs } from "@/components/shell/breadcrumbs";
import { StudyActivityWidget } from "@/components/dashboard/study-activity-widget";
import { QuickActions } from "@/components/dashboard/quick-actions";
import fs from "fs";
import path from "path";

// Mock ui-store for QuickActions and buttons
vi.mock("@/lib/stores/ui-store", () => ({
  useUIStore: vi.fn(() => vi.fn()),
}));

// Mock UploadMaterialDialog
vi.mock("@/components/materials/upload-material-dialog", () => ({
  UploadMaterialDialog: ({ trigger }: any) => <div data-testid="upload-trigger">{trigger}</div>,
}));

describe("Milestone 3 UI & Responsive Design System Repairs", () => {
  describe("Feature 11: TabsList Responsive Overflow", () => {
    it("renders TabsList with overflow-x-auto, scrollbar-none, and max-w-full", () => {
      const html = renderToStaticMarkup(
        <Tabs defaultValue="tab1">
          <TabsList>
            <TabsTrigger value="tab1">Tab 1</TabsTrigger>
            <TabsTrigger value="tab2">Tab 2</TabsTrigger>
          </TabsList>
        </Tabs>
      );
      expect(html).toContain("overflow-x-auto");
      expect(html).toContain("scrollbar-none");
      expect(html).toContain("max-w-full");
      expect(html).toContain("shrink-0");
    });
  });

  describe("Feature 12: Dialog Viewport Inset Margins", () => {
    it("ensures DialogContent includes 100vw-2rem width constraint in source code", () => {
      const dialogSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/ui/dialog.tsx"), "utf-8");
      expect(dialogSrc).toContain("w-[calc(100vw-2rem)] max-w-md");
    });

    it("preserves horizontal and vertical centering during tailwindcss-animate enter/exit keyframes", () => {
      const dialogSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/ui/dialog.tsx"), "utf-8");
      expect(dialogSrc).toContain("data-[state=open]:slide-in-from-left-1/2");
      expect(dialogSrc).toContain("data-[state=open]:slide-in-from-top-[48%]");
      expect(dialogSrc).toContain("data-[state=closed]:slide-out-to-left-1/2");
      expect(dialogSrc).toContain("data-[state=closed]:slide-out-to-top-[48%]");
    });
  });

  describe("Feature 13: Breadcrumb Truncation", () => {
    it("renders breadcrumbs with nowrap containment and truncation constraints", () => {
      const html = renderToStaticMarkup(
        <Breadcrumbs
          trail={[
            { label: "Subjects", href: "/subjects" },
            { label: "A Very Long Subject Name That Should Truncate", href: "/subjects/1" },
            { label: "An Extremely Verbose Topic Title That Exceeds Container Width" },
          ]}
        />
      );
      expect(html).toContain("whitespace-nowrap");
      expect(html).toContain("overflow-hidden");
      expect(html).toContain("truncate");
      expect(html).toContain("max-w-[120px]");
      expect(html).toContain("sm:max-w-[200px]");
    });
  });

  describe("Feature 14: Responsive Page Padding", () => {
    it("verifies all app pages use responsive px-4 py-6 sm:px-6 sm:py-8 padding", () => {
      const appPages = [
        "src/app/(app)/assistant/page.tsx",
        "src/app/(app)/flashcards/page.tsx",
        "src/app/(app)/flashcards/[deckId]/page.tsx",
        "src/app/(app)/groups/page.tsx",
        "src/app/(app)/groups/[groupId]/page.tsx",
        "src/app/(app)/home/page.tsx",
        "src/app/(app)/materials/page.tsx",
        "src/app/(app)/materials/[materialId]/page.tsx",
        "src/app/(app)/quizzes/page.tsx",
        "src/app/(app)/quizzes/[quizId]/page.tsx",
        "src/app/(app)/search/page.tsx",
        "src/app/(app)/settings/page.tsx",
        "src/app/(app)/subjects/page.tsx",
        "src/app/(app)/subjects/[subjectId]/page.tsx",
        "src/app/(app)/subjects/[subjectId]/chapters/[chapterId]/page.tsx",
        "src/app/(app)/subjects/[subjectId]/chapters/[chapterId]/topics/[topicId]/page.tsx",
      ];

      for (const pagePath of appPages) {
        const fullPath = path.resolve(process.cwd(), pagePath);
        if (fs.existsSync(fullPath)) {
          const content = fs.readFileSync(fullPath, "utf-8");
          expect(content).toContain("px-4 py-6 sm:px-6 sm:py-8");
          expect(content).not.toContain("px-6 py-8");
        }
      }
    });
  });

  describe("Feature 15: Dashboard Widgets & Symmetry", () => {
    it("renders StudyActivityWidget with 2-column grid preventing desktop sidebar squeezing", () => {
      const progress = {
        quizzes: { attempts: 5, averageScore: 85, latest: null },
        tutor: { sessions: 3, lastActiveAt: new Date().toISOString() },
        flashcards: { reviewsCompleted: 12, dueCount: 4, totalCards: 20, lastReviewedAt: new Date().toISOString() },
      };

      const html = renderToStaticMarkup(<StudyActivityWidget progress={progress as any} />);
      expect(html).toContain("grid-cols-2");
      expect(html).not.toContain("sm:grid-cols-4");
      expect(html).toContain('data-testid="study-activity-widget"');
    });

    it("renders QuickActions with data-testid and symmetrical tiles without asymmetrical col-span-2", () => {
      const html = renderToStaticMarkup(<QuickActions />);
      expect(html).toContain('data-testid="quick-actions"');
      expect(html).not.toContain("col-span-2 sm:col-span-1");
    });
  });

  describe("Feature 16: Design System Consistency & Empty States", () => {
    it("ensures ConfirmDialog uses variant danger for destructive actions", () => {
      const confirmDialogSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/ui/confirm-dialog.tsx"),
        "utf-8"
      );
      expect(confirmDialogSrc).toContain('variant={destructive ? "danger" : "primary"}');
      expect(confirmDialogSrc).not.toContain('bg-signal-danger text-white hover:bg-signal-danger/90');
    });

    it("ensures Home Page Recent Subjects empty state includes NewSubjectButton action CTA", () => {
      const homeSrc = fs.readFileSync(path.resolve(process.cwd(), "src/app/(app)/home/page.tsx"), "utf-8");
      expect(homeSrc).toContain("NewSubjectButton");
      expect(homeSrc).toContain("action={<NewSubjectButton />}");
    });
  });
});
