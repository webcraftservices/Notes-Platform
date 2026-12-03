/**
 * src/lib/services/__tests__/embedding-azure-pipeline.test.ts
 *
 * Hermetic end-to-end pipeline compatibility tests proving that
 * runEmbeddingJob, syncNoteChunksAndEmbeddings, retrieveRelevantChunks, and
 * executeVectorSearch consume the Azure OpenAI embedding provider seamlessly,
 * write 1536-dim vectors, and record UsageRecord entries with provider="azure".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAzureOpenAIEmbeddingService } from "@/lib/services/embedding-azure";

const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  materialChunk: { deleteMany: vi.fn() },
  noteChunk: { deleteMany: vi.fn() },
  processingJob: { update: vi.fn() },
  note: { findUnique: vi.fn() },
}));

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  processingJob: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  material: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  materialChunk: {
    count: vi.fn(),
  },
  note: {
    findUnique: vi.fn(),
  },
  noteChunk: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  transcript: {
    findUnique: vi.fn(),
  },
}));

const recordAIUsageMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockAzureCreate = vi.hoisted(() => vi.fn());

vi.mock("@prisma/client", () => ({
  Prisma: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
    join: (rows: unknown[]) => ({ rows }),
  },
}));

vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/observability/datadog", () => ({ sendDatadogMetric: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/ai-usage", () => ({ recordAIUsage: recordAIUsageMock }));
vi.mock("@/lib/schema-compat", () => ({
  hasProcessingJobQueueColumns: vi.fn().mockResolvedValue(true),
  PROCESSING_JOB_BASE_SELECT: { id: true },
  hasNoteExternalRefColumn: vi.fn().mockResolvedValue(true),
  NOTE_BASE_SELECT: { id: true },
}));
vi.mock("@/lib/processing-jobs", () => ({
  claimJob: vi.fn().mockResolvedValue(true),
  completeJobWithin: vi.fn().mockResolvedValue(true),
  createJobIfNoneActive: vi.fn(),
  failJob: vi.fn().mockResolvedValue(undefined),
  isJobActive: vi.fn().mockResolvedValue(true),
  notifyJobStatusChange: vi.fn(),
  registerJobContext: vi.fn(),
}));
vi.mock("@/lib/queue/dispatcher", () => ({ dispatchProcessingJob: vi.fn() }));
vi.mock("@/lib/access", () => ({ lockGroupForShare: vi.fn().mockResolvedValue({ deletedAt: null }) }));

vi.mock("openai", async () => {
  const actual = await vi.importActual<typeof import("openai")>("openai");
  return {
    ...actual,
    AzureOpenAI: class MockAzureOpenAI {
      embeddings = { create: mockAzureCreate };
      constructor(_opts: unknown) {}
    },
  };
});

import { runEmbeddingJob } from "@/lib/ingestion";
import { syncNoteChunksAndEmbeddings } from "@/lib/search/note-embedding";
import { retrieveRelevantChunks } from "@/lib/retrieval";
import { executeVectorSearch } from "@/lib/search/vector-search";

function makeVector(seed = 0.05, dim = 1536): number[] {
  return Array.from({ length: dim }, (_, i) => Number((seed + (i % 7) * 0.001).toFixed(6)));
}

describe("Azure OpenAI Embedding Pipeline Compatibility", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      EMBEDDING_PROVIDER: "azure",
      AZURE_OPENAI_ENDPOINT: "https://zenote-test.openai.azure.com",
      AZURE_OPENAI_API_KEY: "test-azure-opaque-key-1234567890",
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "text-embedding-3-small-prod",
      AZURE_OPENAI_API_VERSION: "2024-06-01",
      AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-3-small",
    };

    db.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
    tx.$executeRaw.mockResolvedValue(1);
    tx.materialChunk.deleteMany.mockResolvedValue({ count: 0 });
    tx.noteChunk.deleteMany.mockResolvedValue({ count: 0 });
    tx.processingJob.update.mockResolvedValue({});

    mockAzureCreate.mockImplementation(async ({ input }: { input: string[] }) => ({
      data: input.map((_, index) => ({
        index,
        object: "embedding" as const,
        embedding: makeVector(0.1 + index * 0.01),
      })),
      model: "text-embedding-3-small",
      object: "list" as const,
      usage: { prompt_tokens: input.length * 10, total_tokens: input.length * 10 },
    }));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("runEmbeddingJob ingests MaterialChunks with Azure embeddings and records UsageRecord with provider='azure'", async () => {
    db.processingJob.findUnique.mockResolvedValue({
      id: "job-az-1",
      type: "EMBEDDING",
      materialId: "mat-az-1",
      userId: "user-az-1",
    });
    db.material.findUnique.mockResolvedValue({
      id: "mat-az-1",
      type: "PDF",
      ownerId: "user-az-1",
      workspaceId: "ws-az-1",
      extractedPages: null,
      extractedText: "Distributed consensus and Raft leader election explained cleanly.",
      topic: null,
    });

    await runEmbeddingJob("job-az-1");

    expect(mockAzureCreate).toHaveBeenCalledTimes(1);
    expect(mockAzureCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "text-embedding-3-small-prod",
        dimensions: 1536,
      })
    );
    expect(tx.$executeRaw.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(recordAIUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-az-1",
        workspaceId: "ws-az-1",
        category: "embedding",
        provider: "azure",
        model: "text-embedding-3-small",
        tokensInput: 10,
      })
    );
  });

  it("syncNoteChunksAndEmbeddings indexes NoteChunks with Azure embeddings and records provider='azure'", async () => {
    const noteText = "Spaced repetition reinforces long-term memory consolidation across study sessions.";
    db.note.findUnique.mockResolvedValue({
      id: "note-az-1",
      plainText: noteText,
      authorId: "user-az-1",
      deletedAt: null,
      topic: {
        deletedAt: null,
        chapter: {
          deletedAt: null,
          subject: { workspaceId: "ws-az-1", groupId: null, deletedAt: null },
        },
      },
    });
    db.noteChunk.findMany.mockResolvedValue([]);
    tx.note.findUnique.mockResolvedValue({
      plainText: noteText,
      deletedAt: null,
      topic: null,
    });

    const azureService = createAzureOpenAIEmbeddingService(process.env);

    const res = await syncNoteChunksAndEmbeddings("note-az-1", noteText, {
      embeddingService: azureService,
      userId: "user-az-1",
      workspaceId: "ws-az-1",
    });

    expect(res).toEqual({ chunkCount: 1, embedded: true });
    expect(recordAIUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-az-1",
        workspaceId: "ws-az-1",
        category: "embedding",
        provider: "azure",
        model: "text-embedding-3-small",
        tokensInput: 10,
      })
    );
  });

  it("retrieveRelevantChunks and executeVectorSearch query pgvector using Azure embeddings and log provider='azure'", async () => {
    db.material.findMany.mockResolvedValue([{ id: "mat-az-1" }]);
    db.materialChunk.count.mockResolvedValue(1);
    db.$queryRaw.mockResolvedValue([
      {
        id: "chunk-1",
        materialId: "mat-az-1",
        materialTitle: "Distributed Systems Lecture",
        entityId: "mat-az-1",
        title: "Distributed Systems Lecture",
        chunkId: "chunk-1",
        chunkContent: "Raft consensus",
        content: "Raft consensus",
        pageNumber: 1,
        startSeconds: null,
        endSeconds: null,
        similarity: 0.91,
        similarityScore: 0.91,
        subjectId: null,
        subjectName: null,
        chapterId: null,
        chapterName: null,
        topicId: null,
        topicName: null,
        groupId: null,
        groupName: null,
      },
    ]);

    const retrieved = await retrieveRelevantChunks(
      "Explain Raft consensus",
      {
        ownerType: "workspace",
        workspaceId: "ws-az-1",
        groupId: null,
        subjectId: "sub-1",
        chapterId: null,
        topicId: null,
      },
      "user-az-1"
    );
    expect(retrieved).toHaveLength(1);
    expect(retrieved[0]?.materialId).toBe("mat-az-1");

    const searched = await executeVectorSearch({
      query: "Raft consensus",
      scope: { userId: "user-az-1", personalWorkspaceId: "ws-az-1", activeGroupIds: [] },
      types: ["material", "note"],
    });
    expect(searched.length).toBeGreaterThanOrEqual(1);

    const azureUsageCalls = recordAIUsageMock.mock.calls.filter(
      ([entry]) => entry.provider === "azure" && entry.category === "embedding"
    );
    expect(azureUsageCalls).toHaveLength(2);
    expect(azureUsageCalls[0]![0]).toMatchObject({
      provider: "azure",
      model: "text-embedding-3-small",
      context: { purpose: "query" },
    });
    expect(azureUsageCalls[1]![0]).toMatchObject({
      provider: "azure",
      model: "text-embedding-3-small",
      context: { purpose: "search_query" },
    });
  });
});
