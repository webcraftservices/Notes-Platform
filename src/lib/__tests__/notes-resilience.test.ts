import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  note: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/lib/db", () => ({ db }));

const searchMocks = vi.hoisted(() => ({
  syncNoteSearchIndex: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/search/note-embedding", () => searchMocks);

import { getOrCreateTopicNote, resetNotesSchemaCacheForTesting } from "../notes";
import { getCachedSchemaCapability } from "../schema-compat";

describe("getOrCreateTopicNote schema resilience & 25P02 prevention (Phase 14 externalRef drift)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNotesSchemaCacheForTesting();
  });

  it("probes information_schema BEFORE querying Note and omits externalRef on unmigrated schemas (zero 42703 / zero 25P02)", async () => {
    db.$queryRaw.mockResolvedValueOnce([
      {
        noteExternalRef: false,
        processingJobAttempts: false,
        processingJobUpdatedAt: false,
        connectedAccountWatch: false,
        subscriptionBilling: false,
        orphanStorageCleanupTable: false,
        billingWebhookEventTable: false,
      },
    ]);

    const mockNote = {
      id: "note-baseline-1",
      topicId: "topic-1",
      authorId: "user-1",
      title: "Algebra Basics",
      plainText: "Algebra Basics",
      source: "MANUAL",
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      blocks: [],
    };

    const tx = {
      note: {
        findFirst: vi.fn().mockResolvedValueOnce(mockNote),
        create: vi.fn(),
      },
    };
    db.$transaction.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const note = await getOrCreateTopicNote(
      { id: "topic-1", name: "Algebra Basics" },
      "user-1"
    );

    expect(note.id).toBe("note-baseline-1");
    // Only ONE findFirst inside $transaction — never triggers 42703 or retries on an aborted tx
    expect(tx.note.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.note.findFirst.mock.calls[0]?.[0]?.select).not.toHaveProperty("externalRef");
    expect(getCachedSchemaCapability("noteExternalRef")).toBe(false);
  });

  it("never retries on an aborted transaction when managing its own $transaction; opens a brand-new transaction after rollback", async () => {
    const error42703 = Object.assign(new Error('column "externalRef" does not exist'), { code: "42703" });

    const createdNote = {
      id: "note-created-new-tx",
      topicId: "topic-2",
      authorId: "user-1",
      title: "Calculus",
      plainText: "Calculus",
      source: "MANUAL",
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      blocks: [],
    };

    // Simulate non-information_schema environment ($queryRaw returns undefined) where 1st tx aborts on 42703
    db.$queryRaw.mockResolvedValue(undefined);

    const tx1 = {
      note: {
        findFirst: vi.fn().mockRejectedValueOnce(error42703),
        create: vi.fn(),
      },
    };
    const tx2 = {
      note: {
        findFirst: vi.fn().mockResolvedValueOnce(null),
        create: vi.fn().mockResolvedValueOnce(createdNote),
      },
    };

    db.$transaction
      .mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => fn(tx1))
      .mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => fn(tx2));

    const note = await getOrCreateTopicNote(
      { id: "topic-2", name: "Calculus" },
      "user-1"
    );

    expect(note.id).toBe("note-created-new-tx");
    // Crucial: tx1 was NEVER queried a second time after failing (preventing 25P02!)
    expect(tx1.note.findFirst).toHaveBeenCalledTimes(1);
    expect(tx1.note.create).not.toHaveBeenCalled();
    // tx2 opened fresh after tx1 rolled back and succeeded on the first query with base select
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx2.note.findFirst).toHaveBeenCalledTimes(1);
    expect(tx2.note.findFirst.mock.calls[0]?.[0]?.select).not.toHaveProperty("externalRef");
    expect(tx2.note.create).toHaveBeenCalledTimes(1);
    expect(tx2.note.create.mock.calls[0]?.[0]?.select).not.toHaveProperty("externalRef");
  });

  it("when given an external caller tx without information_schema support, rethrows 42703 without issuing another query on the aborted tx and marks cache false", async () => {
    const error42703 = Object.assign(new Error('column "externalRef" does not exist'), { code: "42703" });
    const callerTx = {
      note: {
        findFirst: vi.fn().mockRejectedValueOnce(error42703),
        create: vi.fn(),
      },
    };

    await expect(
      getOrCreateTopicNote({ id: "topic-3", name: "Linear Algebra" }, "user-1", {
        tx: callerTx as any,
      })
    ).rejects.toThrow(/externalRef/i);

    expect(callerTx.note.findFirst).toHaveBeenCalledTimes(1);
    expect(callerTx.note.create).not.toHaveBeenCalled();
    expect(getCachedSchemaCapability("noteExternalRef")).toBe(false);
  });

  it("never caches capability as false on transient database connectivity errors", async () => {
    const connErr = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    db.$queryRaw.mockRejectedValueOnce(connErr);

    await expect(
      getOrCreateTopicNote({ id: "topic-4", name: "Optics" }, "user-1")
    ).rejects.toThrow(/ECONNREFUSED/);

    expect(getCachedSchemaCapability("noteExternalRef")).toBeNull();
  });
});
