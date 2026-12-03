import React, { act, createElement } from "react";
(globalThis as unknown as { React: typeof React }).React = React;
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-expect-error jsdom lacks type declaration in project devDependencies
import { JSDOM } from "jsdom";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  connectedAccount: {
    findFirst: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
  },
  note: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  processingJob: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
  },
  material: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
}));
vi.mock("@/lib/db", () => ({ db }));

vi.mock("@/lib/crypto", () => ({
  encryptSecret: (val: string) => `enc:${val}`,
  decryptSecret: (val: string) => val.replace(/^enc:/, ""),
}));

const oauthMocks = vi.hoisted(() => ({
  refreshGoogleAccessToken: vi.fn(),
  revokeGoogleToken: vi.fn().mockResolvedValue(undefined),
  GOOGLE_DRIVE_SCOPES: ["scope1"],
}));
vi.mock("@/lib/services/google-oauth", () => oauthMocks);

const searchMocks = vi.hoisted(() => ({
  syncNoteSearchIndex: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/search/note-embedding", () => searchMocks);

const accessMocks = vi.hoisted(() => ({
  assertActiveGroupMemberForCreation: vi.fn().mockResolvedValue({ id: "gm-1", role: "MEMBER" }),
  lockGroupForShare: vi.fn().mockResolvedValue({ id: "grp-1", deletedAt: null }),
  NotAuthorizedError: class NotAuthorizedError extends Error {
    constructor() {
      super("Not authorized");
      this.name = "NotAuthorizedError";
    }
  },
}));
vi.mock("@/lib/access", () => accessMocks);

const processingJobsMocks = vi.hoisted(() => ({
  createJobIfNoneActiveWithin: vi.fn(),
  INTERRUPTED_JOB_MESSAGE: "Processing was interrupted by a server restart. We've settled this attempt.",
  notifyJobStatusChange: vi.fn(),
  staleAfterMs: vi.fn().mockReturnValue(60_000),
}));
vi.mock("@/lib/processing-jobs", () => processingJobsMocks);

vi.mock("@/lib/google-drive-sync", () => ({
  renewExpiringWatchChannels: vi.fn().mockResolvedValue({ checked: 1, renewed: 1, failed: 0 }),
}));

vi.mock("@/lib/services/storage-cleanup", () => ({
  retryPendingOrphanStorageCleanups: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({
    children,
    open,
    onOpenChange,
  }: {
    children: React.ReactNode;
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
  }) =>
    createElement(
      "div",
      { "data-testid": "notification-dropdown", "data-open": String(Boolean(open)) },
      createElement("button", {
        type: "button",
        "data-testid": "open-notifications-trigger",
        onClick: () => onOpenChange?.(true),
      }),
      children
    ),
  DropdownMenuTrigger: ({
    children,
    "aria-label": ariaLabel,
  }: {
    children: React.ReactNode;
    "aria-label"?: string;
  }) => createElement("button", { type: "button", "aria-label": ariaLabel }, children),
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) =>
    createElement("div", null, children),
}));

import { getValidGoogleAccessToken, GoogleNotConnectedError } from "@/lib/google-connection";
import {
  GoogleApiError,
  GOOGLE_RECONNECT_REQUIRED,
  GOOGLE_TEMPORARILY_UNAVAILABLE,
} from "@/lib/services/google-errors";
import { getOrCreateTopicNote } from "@/lib/notes";
import { NotAuthorizedError } from "@/lib/access";
import {
  reconcileStrandedProcessingJobs,
  pruneCompletedProcessingJobs,
} from "@/lib/queue/reconciliation";
import { classifyApiError, classifyFetchError, sanitizeErrorMessage } from "@/lib/safe-error";
import { createEmptyFlashcardProgress, type StudyProgress } from "@/lib/study-progress";
import { StudyActivityWidget } from "@/components/dashboard/study-activity-widget";
import {
  NotificationBell,
  formatNotificationDistance,
} from "@/components/notifications/notification-bell";
import {
  StudyProgressPanel,
  formatSafeDistance,
} from "@/components/topics/study-progress-panel";

describe("Tier 5 Adversarial Coverage Hardening Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.material.findMany.mockResolvedValue([]);
    db.connectedAccount.update.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("Google Connection State Boundaries", () => {
    it("ADV-GC-01: self-heals by resetting RECONNECT_REQUIRED to IDLE upon successful refresh", async () => {
      db.connectedAccount.findFirst.mockResolvedValueOnce({
        id: "acc-1",
        userId: "usr-1",
        accessToken: "enc:expired",
        refreshToken: "enc:refresh",
        expiresAt: new Date(Date.now() - 1000),
        syncStatus: "RECONNECT_REQUIRED",
        lastSyncError: GOOGLE_RECONNECT_REQUIRED,
      });
      oauthMocks.refreshGoogleAccessToken.mockResolvedValueOnce({
        access_token: "healed-token",
        expires_in: 3600,
        scope: "scope1",
        token_type: "Bearer",
      });

      const token = await getValidGoogleAccessToken("usr-1");
      expect(token).toBe("healed-token");
      expect(db.connectedAccount.update).toHaveBeenCalledWith({
        where: { id: "acc-1" },
        data: expect.objectContaining({
          accessToken: "enc:healed-token",
          syncStatus: "IDLE",
          lastSyncError: null,
        }),
      });
    });

    it("ADV-GC-02: preserves existing syncStatus and does not mark RECONNECT_REQUIRED on transient 5xx outage", async () => {
      db.connectedAccount.findFirst.mockResolvedValueOnce({
        id: "acc-1",
        userId: "usr-1",
        accessToken: "enc:expired",
        refreshToken: "enc:refresh",
        expiresAt: new Date(Date.now() - 1000),
        syncStatus: "IDLE",
      });
      oauthMocks.refreshGoogleAccessToken.mockRejectedValueOnce(
        new GoogleApiError("Service Unavailable", {
          status: 503,
          publicMessage: GOOGLE_TEMPORARILY_UNAVAILABLE,
        })
      );

      await expect(getValidGoogleAccessToken("usr-1")).rejects.toThrow("Service Unavailable");
      expect(db.connectedAccount.update).not.toHaveBeenCalled();
    });

    it("ADV-GC-03: marks RECONNECT_REQUIRED and throws GoogleApiError when refreshToken is missing", async () => {
      db.connectedAccount.findFirst.mockResolvedValueOnce({
        id: "acc-1",
        userId: "usr-1",
        accessToken: "enc:expired",
        refreshToken: null,
        expiresAt: new Date(Date.now() - 1000),
        syncStatus: "IDLE",
      });

      await expect(getValidGoogleAccessToken("usr-1")).rejects.toThrow(GoogleApiError);
      expect(db.connectedAccount.update).toHaveBeenCalledWith({
        where: { id: "acc-1" },
        data: {
          syncStatus: "RECONNECT_REQUIRED",
          lastSyncError: GOOGLE_RECONNECT_REQUIRED,
        },
      });
      expect(oauthMocks.refreshGoogleAccessToken).not.toHaveBeenCalled();
    });

    it("ADV-GC-04: bypasses token refresh when cached access token has >60s remaining", async () => {
      db.connectedAccount.findFirst.mockResolvedValueOnce({
        id: "acc-1",
        userId: "usr-1",
        accessToken: "enc:still-fresh-token",
        refreshToken: "enc:refresh",
        expiresAt: new Date(Date.now() + 120_000),
        syncStatus: "IDLE",
      });

      const token = await getValidGoogleAccessToken("usr-1");
      expect(token).toBe("still-fresh-token");
      expect(oauthMocks.refreshGoogleAccessToken).not.toHaveBeenCalled();
      expect(db.connectedAccount.update).not.toHaveBeenCalled();
    });

    it("ADV-GC-05: throws GoogleNotConnectedError when account does not exist", async () => {
      db.connectedAccount.findFirst.mockResolvedValueOnce(null);
      await expect(getValidGoogleAccessToken("usr-missing")).rejects.toThrow(GoogleNotConnectedError);
    });
  });

  describe("Topic Note Hierarchy Boundaries", () => {
    it("ADV-NOTE-01: throws NotAuthorizedError when live topic is soft-deleted", async () => {
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        topic: {
          findUnique: vi.fn().mockResolvedValueOnce({
            id: "top-1",
            deletedAt: new Date(),
            chapter: { deletedAt: null, subject: { deletedAt: null, groupId: null } },
          }),
        },
        note: { findFirst: vi.fn(), create: vi.fn() },
      };

      await expect(
        getOrCreateTopicNote(
          { id: "top-1", name: "Dead Topic" },
          "usr-1",
          { tx: tx as unknown as Prisma.TransactionClient }
        )
      ).rejects.toThrow(NotAuthorizedError);
    });

    it("ADV-NOTE-02: throws NotAuthorizedError when parent chapter is soft-deleted", async () => {
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        topic: {
          findUnique: vi.fn().mockResolvedValueOnce({
            id: "top-1",
            deletedAt: null,
            chapter: { deletedAt: new Date(), subject: { deletedAt: null, groupId: null } },
          }),
        },
        note: { findFirst: vi.fn(), create: vi.fn() },
      };

      await expect(
        getOrCreateTopicNote(
          { id: "top-1", name: "Dead Chapter" },
          "usr-1",
          { tx: tx as unknown as Prisma.TransactionClient }
        )
      ).rejects.toThrow(NotAuthorizedError);
    });

    it("ADV-NOTE-03: throws NotAuthorizedError when grandparent subject is soft-deleted", async () => {
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        topic: {
          findUnique: vi.fn().mockResolvedValueOnce({
            id: "top-1",
            deletedAt: null,
            chapter: { deletedAt: null, subject: { deletedAt: new Date(), groupId: null } },
          }),
        },
        note: { findFirst: vi.fn(), create: vi.fn() },
      };

      await expect(
        getOrCreateTopicNote(
          { id: "top-1", name: "Dead Subject" },
          "usr-1",
          { tx: tx as unknown as Prisma.TransactionClient }
        )
      ).rejects.toThrow(NotAuthorizedError);
    });

    it("ADV-NOTE-04: catches concurrent soft-deletion after advisory lock acquisition", async () => {
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        topic: {
          findUnique: vi
            .fn()
            .mockResolvedValueOnce({
              id: "top-1",
              deletedAt: null,
              chapter: { deletedAt: null, subject: { deletedAt: null, groupId: null } },
            })
            .mockResolvedValueOnce({
              id: "top-1",
              deletedAt: new Date(),
              chapter: { deletedAt: null, subject: { deletedAt: null, groupId: null } },
            }),
        },
        note: { findFirst: vi.fn(), create: vi.fn() },
      };

      await expect(
        getOrCreateTopicNote(
          { id: "top-1", name: "Raced Topic" },
          "usr-1",
          { tx: tx as unknown as Prisma.TransactionClient }
        )
      ).rejects.toThrow(NotAuthorizedError);
      expect(tx.note.findFirst).not.toHaveBeenCalled();
    });

    it("ADV-NOTE-05: rejects non-members of group topic via assertActiveGroupMemberForCreation", async () => {
      accessMocks.assertActiveGroupMemberForCreation.mockRejectedValueOnce(
        new accessMocks.NotAuthorizedError()
      );
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        groupMember: { findFirst: vi.fn() },
        topic: {
          findUnique: vi.fn().mockResolvedValueOnce({
            id: "top-1",
            deletedAt: null,
            chapter: { deletedAt: null, subject: { deletedAt: null, groupId: "grp-1" } },
          }),
        },
        note: { findFirst: vi.fn(), create: vi.fn() },
      };

      await expect(
        getOrCreateTopicNote(
          { id: "top-1", name: "Group Topic" },
          "usr-outsider",
          { tx: tx as unknown as Prisma.TransactionClient }
        )
      ).rejects.toThrow(NotAuthorizedError);
      expect(accessMocks.assertActiveGroupMemberForCreation).toHaveBeenCalledWith(
        tx,
        "grp-1",
        "usr-outsider"
      );
      expect(tx.note.create).not.toHaveBeenCalled();
    });

    it("ADV-NOTE-06: honors deferIndexSync option and skips search index synchronization", async () => {
      const createdNote = {
        id: "note-1",
        topicId: "top-1",
        authorId: "usr-1",
        title: "Deferred",
        plainText: "Deferred",
        source: "MANUAL",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        blocks: [],
      };
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        topic: {
          findUnique: vi.fn().mockResolvedValue({
            id: "top-1",
            deletedAt: null,
            chapter: { deletedAt: null, subject: { deletedAt: null, groupId: null } },
          }),
        },
        note: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue(createdNote),
        },
      };

      const note = await getOrCreateTopicNote(
        { id: "top-1", name: "Deferred" },
        "usr-1",
        { tx: tx as unknown as Prisma.TransactionClient, deferIndexSync: true }
      );

      expect(note.id).toBe("note-1");
      expect(searchMocks.syncNoteSearchIndex).not.toHaveBeenCalled();
    });

    it("ADV-NOTE-07: bypasses note creation and search indexing when note already exists", async () => {
      const existingNote = {
        id: "note-existing",
        topicId: "top-1",
        authorId: "usr-1",
        title: "Existing",
        plainText: "Existing",
        source: "MANUAL",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        blocks: [],
      };
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        topic: {
          findUnique: vi.fn().mockResolvedValue({
            id: "top-1",
            deletedAt: null,
            chapter: { deletedAt: null, subject: { deletedAt: null, groupId: null } },
          }),
        },
        note: {
          findFirst: vi.fn().mockResolvedValue(existingNote),
          create: vi.fn(),
        },
      };

      const note = await getOrCreateTopicNote(
        { id: "top-1", name: "Existing" },
        "usr-1",
        { tx: tx as unknown as Prisma.TransactionClient }
      );

      expect(note.id).toBe("note-existing");
      expect(tx.note.create).not.toHaveBeenCalled();
      expect(searchMocks.syncNoteSearchIndex).not.toHaveBeenCalled();
    });
  });

  describe("Reconciliation & Crash Recovery Boundaries", () => {
    it("ADV-REC-01: cancels stranded job immediately when material was soft-deleted", async () => {
      const stranded = {
        id: "job-1",
        userId: "usr-1",
        materialId: "mat-dead",
        type: "DOCUMENT_EXTRACTION",
        status: "QUEUED",
        createdAt: new Date(Date.now() - 100_000),
        startedAt: null,
        attempts: 0,
        maxAttempts: 3,
        updatedAt: null,
      };

      db.processingJob.findMany.mockResolvedValueOnce([stranded]);
      db.material.findUnique.mockResolvedValueOnce({
        deletedAt: new Date(),
        extractedText: null,
        storageKey: null,
      });
      db.processingJob.updateMany.mockResolvedValueOnce({ count: 1 });

      const summary = await reconcileStrandedProcessingJobs();
      expect(summary.scannedJobs).toBe(1);
      expect(summary.requeuedJobs).toBe(0);
      expect(db.processingJob.updateMany).toHaveBeenCalledWith({
        where: { id: "job-1", status: { in: ["QUEUED", "RUNNING"] } },
        data: expect.objectContaining({ status: "CANCELLED" }),
      });
    });

    it("ADV-REC-02: settles stranded material as READY when prior content existed", async () => {
      const exhausted = {
        id: "job-exhausted-ready",
        userId: "usr-1",
        materialId: "mat-prior",
        type: "GOOGLE_SYNC",
        status: "RUNNING",
        createdAt: new Date(Date.now() - 300_000),
        startedAt: new Date(Date.now() - 300_000),
        attempts: 3,
        maxAttempts: 3,
        updatedAt: new Date(Date.now() - 300_000),
      };

      db.processingJob.findMany.mockResolvedValueOnce([exhausted]);
      db.material.findUnique.mockResolvedValue({
        deletedAt: null,
        extractedText: "Previously extracted text",
        storageKey: null,
        externalRef: { provider: "google_drive", syncStatus: "SYNCING" },
      });
      db.processingJob.updateMany.mockResolvedValueOnce({ count: 1 });
      db.material.updateMany.mockResolvedValueOnce({ count: 1 });

      const summary = await reconcileStrandedProcessingJobs();
      expect(summary.failedExhaustedJobs).toBe(1);
      expect(db.material.updateMany).toHaveBeenCalledWith({
        where: { id: "mat-prior", status: "PROCESSING" },
        data: expect.objectContaining({
          status: "READY",
          externalRef: expect.objectContaining({ syncStatus: "ERROR" }),
        }),
      });
    });

    it("ADV-REC-03: settles stranded material as FAILED when no prior content existed", async () => {
      const exhausted = {
        id: "job-exhausted-empty",
        userId: "usr-1",
        materialId: "mat-empty",
        type: "DOCUMENT_EXTRACTION",
        status: "RUNNING",
        createdAt: new Date(Date.now() - 300_000),
        startedAt: new Date(Date.now() - 300_000),
        attempts: 3,
        maxAttempts: 3,
        updatedAt: new Date(Date.now() - 300_000),
      };

      db.processingJob.findMany.mockResolvedValueOnce([exhausted]);
      db.material.findUnique.mockResolvedValue({
        deletedAt: null,
        extractedText: null,
        storageKey: null,
        externalRef: null,
      });
      db.processingJob.updateMany.mockResolvedValueOnce({ count: 1 });
      db.material.updateMany.mockResolvedValueOnce({ count: 1 });

      const summary = await reconcileStrandedProcessingJobs();
      expect(summary.failedExhaustedJobs).toBe(1);
      expect(db.material.updateMany).toHaveBeenCalledWith({
        where: { id: "mat-empty", status: "PROCESSING" },
        data: { status: "FAILED" },
      });
    });

    it("ADV-REC-04: prunes completed processing jobs older than retentionDays", async () => {
      db.processingJob.deleteMany.mockResolvedValueOnce({ count: 25 });
      const res = await pruneCompletedProcessingJobs(30);
      expect(res.deletedCount).toBe(25);
    });

    it("ADV-REC-05: safely handles nullish processingMaterials from db.material.findMany", async () => {
      db.processingJob.findMany.mockResolvedValueOnce([]);
      db.material.findMany.mockResolvedValueOnce(undefined);

      const summary = await reconcileStrandedProcessingJobs();
      expect(summary.scannedJobs).toBe(0);
      expect(summary.strandedMaterialsRecovered).toBe(0);
    });

    it("ADV-REC-06: safely handles nullish candidates from db.processingJob.findMany", async () => {
      db.processingJob.findMany.mockResolvedValueOnce(undefined);

      const summaryUndefined = await reconcileStrandedProcessingJobs();
      expect(summaryUndefined.scannedJobs).toBe(0);
      expect(summaryUndefined.requeuedJobs).toBe(0);

      db.processingJob.findMany.mockResolvedValueOnce(null);

      const summaryNull = await reconcileStrandedProcessingJobs();
      expect(summaryNull.scannedJobs).toBe(0);
      expect(summaryNull.requeuedJobs).toBe(0);
    });

    it("ADV-REC-07: degrades gracefully if db.material.findMany rejects without aborting job metrics", async () => {
      const stranded = {
        id: "job-requeue-ok",
        userId: "usr-1",
        materialId: null,
        type: "DOCUMENT_EXTRACTION",
        status: "QUEUED",
        createdAt: new Date(Date.now() - 100_000),
        startedAt: null,
        attempts: 0,
        maxAttempts: 3,
        updatedAt: null,
      };

      db.processingJob.findMany.mockResolvedValueOnce([stranded]);
      db.processingJob.updateMany.mockResolvedValueOnce({ count: 1 });
      db.material.findMany.mockRejectedValueOnce(new Error("DB connection lost"));

      const summary = await reconcileStrandedProcessingJobs();
      expect(summary.scannedJobs).toBe(1);
      expect(summary.requeuedJobs).toBe(1);
      expect(summary.requeuedJobIds).toEqual(["job-requeue-ok"]);
      expect(summary.strandedMaterialsRecovered).toBe(0);
    });
  });

  describe("Safe Error Sanitization & Status Classification", () => {
    it("ADV-ERR-01: redacts database error codes 42703, P2002, and P2025", () => {
      expect(sanitizeErrorMessage("PostgreSQL 42703 undefined_column")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Unique constraint failed P2002")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Record to update not found P2025")).toBe(
        "An unexpected error occurred. Please try again."
      );
    });

    it("ADV-ERR-03: redacts credentials, bearer tokens, api keys, and passwords", () => {
      expect(sanitizeErrorMessage("Server secret bearer_tok_123 leaked")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Invalid api_key supplied")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Database password authentication failed")).toBe(
        "An unexpected error occurred. Please try again."
      );
    });

    it("ADV-ERR-04: redacts schema drift fields (watchChannelId, attempts, externalRef)", () => {
      expect(sanitizeErrorMessage("column Note.externalRef does not exist")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Missing watchChannelId in payload")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Exceeded attempts column threshold")).toBe(
        "An unexpected error occurred. Please try again."
      );
    });

    it("ADV-ERR-05: classifies HTTP status codes 400, 401, 403, 404, 408, 409, 429, 500, 503, 504", () => {
      expect(classifyApiError(400)).toMatchObject({ category: "validation", isRetryable: false });
      expect(classifyApiError(401)).toMatchObject({ category: "unauthorized", isRetryable: false });
      expect(classifyApiError(403)).toMatchObject({ category: "forbidden", isRetryable: false });
      expect(classifyApiError(404)).toMatchObject({ category: "not_found", isRetryable: false });
      expect(classifyApiError(408)).toMatchObject({ category: "timeout", isRetryable: true });
      expect(classifyApiError(409)).toMatchObject({ category: "validation", isRetryable: false });
      expect(classifyApiError(429, { code: "AI_QUOTA_EXCEEDED" })).toMatchObject({
        category: "quota",
        isRetryable: false,
      });
      expect(classifyApiError(500)).toMatchObject({ category: "unknown", isRetryable: true });
      expect(classifyApiError(503)).toMatchObject({
        category: "provider_unavailable",
        isRetryable: true,
      });
      expect(classifyApiError(504)).toMatchObject({ category: "timeout", isRetryable: true });
    });

    it("ADV-ERR-07: classifies fetch errors (AbortError, TypeError, and ECONNREFUSED)", () => {
      const abort = new Error("aborted");
      abort.name = "AbortError";
      expect(classifyFetchError(abort).category).toBe("timeout");

      const net = new TypeError("Failed to fetch");
      expect(classifyFetchError(net).category).toBe("network");

      const connRefused = new Error("connect ECONNREFUSED 127.0.0.1:5432");
      expect(classifyFetchError(connRefused).category).toBe("network");
    });
  });

  describe("Dashboard & Notification Date Resilience", () => {
    it("ADV-WIDGET-01: renders latest study distance across multiple activities", () => {
      const progress: StudyProgress = {
        quizzes: {
          attempts: 2,
          uniqueQuizzesAttempted: 1,
          latest: {
            id: "qa-1",
            quizId: "q-1",
            quizTitle: "Bio Quiz",
            score: 90,
            startedAt: new Date(Date.now() - 3 * 86_400_000),
            completedAt: new Date(Date.now() - 2 * 86_400_000),
          },
          bestScore: 90,
          averageScore: 85,
          history: [],
        },
        tutor: {
          sessions: 1,
          messages: 4,
          lastActiveAt: new Date(Date.now() - 60_000),
        },
        flashcards: {
          ...createEmptyFlashcardProgress(),
          reviewsCompleted: 5,
          totalCards: 10,
          dueCount: 3,
          lastReviewedAt: new Date(Date.now() - 5 * 86_400_000),
        },
      };

      const html = renderToStaticMarkup(createElement(StudyActivityWidget, { progress }));
      expect(html).toContain("Last studied");
      expect(html).toContain("1 minute ago");
    });

    it("ADV-WIDGET-02: renders EmptyState when all activities are 0", () => {
      const progress: StudyProgress = {
        quizzes: {
          attempts: 0,
          uniqueQuizzesAttempted: 0,
          latest: null,
          bestScore: null,
          averageScore: null,
          history: [],
        },
        tutor: { sessions: 0, messages: 0, lastActiveAt: null },
        flashcards: createEmptyFlashcardProgress(),
      };

      const html = renderToStaticMarkup(createElement(StudyActivityWidget, { progress }));
      expect(html).toContain("No study activity yet");
    });

    it("ADV-WIDGET-03: renders dash '—' when all activity timestamps are null", () => {
      const progress: StudyProgress = {
        quizzes: {
          attempts: 1,
          uniqueQuizzesAttempted: 1,
          latest: null,
          bestScore: 80,
          averageScore: 80,
          history: [],
        },
        tutor: { sessions: 0, messages: 0, lastActiveAt: null },
        flashcards: createEmptyFlashcardProgress(),
      };

      const html = renderToStaticMarkup(createElement(StudyActivityWidget, { progress }));
      expect(html).toContain("Last studied");
      expect(html).toContain("—");
    });

    it("ADV-WIDGET-04: ignores corrupted invalid date values without throwing RangeError", () => {
      const progress: StudyProgress = {
        quizzes: {
          attempts: 1,
          uniqueQuizzesAttempted: 1,
          latest: {
            id: "qa-bad",
            quizId: "q-1",
            quizTitle: "Corrupted Quiz",
            score: 75,
            startedAt: new Date("invalid-date") as unknown as Date,
            completedAt: "invalid-corrupted-date" as unknown as Date,
          },
          bestScore: 75,
          averageScore: 75,
          history: [],
        },
        tutor: {
          sessions: 1,
          messages: 2,
          lastActiveAt: "not-a-valid-timestamp" as unknown as Date,
        },
        flashcards: createEmptyFlashcardProgress(),
      };

      const html = renderToStaticMarkup(createElement(StudyActivityWidget, { progress }));
      expect(html).toContain("Last studied");
      expect(html).toContain("—");
    });

    it("ADV-NOTIF-01: safely formats corrupted notification createdAt without throwing RangeError", () => {
      expect(formatNotificationDistance("invalid-date-format")).toBe("recently");
      expect(formatNotificationDistance(null)).toBe("recently");
      expect(formatNotificationDistance(undefined)).toBe("recently");
      expect(formatNotificationDistance(new Date(Date.now() - 120_000))).toContain("minute");
    });

    it("ADV-NOTIF-02: NotificationBell pollUnreadCount handles JSON 'null', malformed JSON, and empty responses safely", async () => {
      vi.useFakeTimers();
      const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
      const prevWindow = (globalThis as unknown as { window?: unknown }).window;
      const prevDocument = (globalThis as unknown as { document?: unknown }).document;
      const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

      Object.defineProperty(dom.window.document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      (globalThis as unknown as { window: unknown }).window = dom.window;
      (globalThis as unknown as { document: unknown }).document = dom.window.document;
      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

      const fetchMock = vi
        .fn()
        // 1st poll (mount): valid JSON "null" -> resolves to null
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => null,
        })
        // 2nd poll (30s interval): malformed JSON -> SyntaxError
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("Unexpected token < in JSON");
          },
        })
        // 3rd poll (60s interval): empty object
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({}),
        });
      vi.stubGlobal("fetch", fetchMock);

      const rootEl = dom.window.document.getElementById("root")!;
      const root = createRoot(rootEl);

      try {
        await act(async () => {
          root.render(createElement(NotificationBell));
        });
        expect(rootEl.innerHTML).toContain('aria-label="Notifications"');

        // Advance past 30s interval -> triggers pollUnreadCount(true) with malformed JSON
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(rootEl.innerHTML).toContain('aria-label="Notifications"');

        // Advance another 30s interval -> triggers pollUnreadCount(true) with empty response
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(rootEl.innerHTML).toContain('aria-label="Notifications"');
        expect(fetchMock).toHaveBeenCalledTimes(3);
      } finally {
        await act(async () => {
          root.unmount();
        });
        (globalThis as unknown as { window?: unknown }).window = prevWindow;
        (globalThis as unknown as { document?: unknown }).document = prevDocument;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
      }
    });

    it("ADV-NOTIF-03: NotificationBell handleOpenChange handles JSON 'null', malformed JSON, and empty responses safely", async () => {
      const payloads = [
        { label: "JSON null", json: async () => null },
        {
          label: "malformed JSON",
          json: async () => {
            throw new SyntaxError("Unexpected end of JSON input");
          },
        },
        { label: "empty object", json: async () => ({}) },
      ];

      for (const payload of payloads) {
        const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
        const prevWindow = (globalThis as unknown as { window?: unknown }).window;
        const prevDocument = (globalThis as unknown as { document?: unknown }).document;
        const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

        Object.defineProperty(dom.window.document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        (globalThis as unknown as { window: unknown }).window = dom.window;
        (globalThis as unknown as { document: unknown }).document = dom.window.document;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

        const fetchMock = vi.fn().mockImplementation(async (url: string) => {
          if (url.includes("unread=true")) {
            return { ok: true, status: 200, json: async () => ({ unreadCount: 0 }) };
          }
          return { ok: true, status: 200, json: payload.json };
        });
        vi.stubGlobal("fetch", fetchMock);

        const rootEl = dom.window.document.getElementById("root")!;
        const root = createRoot(rootEl);

        try {
          await act(async () => {
            root.render(createElement(NotificationBell));
          });

          const openTrigger = rootEl.querySelector(
            '[data-testid="open-notifications-trigger"]'
          ) as HTMLButtonElement | null;
          expect(openTrigger).not.toBeNull();

          await act(async () => {
            openTrigger!.click();
          });

          expect(rootEl.textContent).toContain("You're all caught up.");
          expect(rootEl.innerHTML).toContain('aria-label="Notifications"');
        } finally {
          await act(async () => {
            root.unmount();
          });
          (globalThis as unknown as { window?: unknown }).window = prevWindow;
          (globalThis as unknown as { document?: unknown }).document = prevDocument;
          (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
        }
      }
    });

    it("ADV-PANEL-01: formatSafeDistance returns '—' on missing or invalid date values without throwing RangeError", () => {
      expect(formatSafeDistance(null)).toBe("—");
      expect(formatSafeDistance(undefined)).toBe("—");
      expect(formatSafeDistance("")).toBe("—");
      expect(formatSafeDistance("invalid-corrupted-date")).toBe("—");
      expect(formatSafeDistance(new Date("bad"))).toBe("—");
      expect(formatSafeDistance(new Date(1e16))).toBe("—");
      expect(formatSafeDistance(new Date(Date.now() - 120_000))).toContain("minute");
    });

    it("ADV-PANEL-02: StudyProgressPanel renders '—' cleanly on corrupted quiz and tutor timestamps without RangeError", async () => {
      const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
      const prevWindow = (globalThis as unknown as { window?: unknown }).window;
      const prevDocument = (globalThis as unknown as { document?: unknown }).document;
      const prevAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

      (globalThis as unknown as { window: unknown }).window = dom.window;
      (globalThis as unknown as { document: unknown }).document = dom.window.document;
      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            quizzes: {
              attempts: 2,
              latest: { score: 85, completedAt: "corrupted-quiz-date" },
              bestScore: 90,
              averageScore: 85,
            },
            tutor: {
              sessions: 1,
              messages: 4,
              lastActiveAt: "not-a-valid-tutor-timestamp",
            },
          }),
        })
      );

      const rootEl = dom.window.document.getElementById("root")!;
      const root = createRoot(rootEl);

      try {
        await act(async () => {
          root.render(createElement(StudyProgressPanel, { topicId: "top-adv-1" }));
        });

        expect(rootEl.textContent).toContain("Quiz attempts");
        expect(rootEl.textContent).toContain("Last quiz activity");
        expect(rootEl.textContent).toContain("Last tutor activity");
        expect(rootEl.textContent).toContain("—");
      } finally {
        await act(async () => {
          root.unmount();
        });
        (globalThis as unknown as { window?: unknown }).window = prevWindow;
        (globalThis as unknown as { document?: unknown }).document = prevDocument;
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
      }
    });
  });
});
