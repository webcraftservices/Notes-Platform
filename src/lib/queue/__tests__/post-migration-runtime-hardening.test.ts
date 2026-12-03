import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  hasQueueCols: true,
}));

const db = vi.hoisted(() => ({
  processingJob: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
  },
  material: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/schema-compat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/schema-compat")>();
  return {
    ...actual,
    hasProcessingJobQueueColumns: vi.fn(async () => state.hasQueueCols),
  };
});

import { recordWorkerExecutionMetadata } from "@/lib/queue/worker";
import { reconcileStrandedProcessingJobs } from "@/lib/queue/reconciliation";

describe("Post-Migration Runtime Hardening — Worker Telemetry & Reconciler Reset", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.hasQueueCols = true;
    db.material.findMany.mockResolvedValue([]);
  });

  it("persists workerId and queueJobId on active ProcessingJob rows when queue columns exist", async () => {
    db.processingJob.updateMany.mockResolvedValueOnce({ count: 1 });

    const ok = await recordWorkerExecutionMetadata(
      "job-123",
      "worker-aca-1",
      "DOCUMENT_EXTRACTION_job-123"
    );

    expect(ok).toBe(true);
    expect(db.processingJob.updateMany).toHaveBeenCalledWith({
      where: { id: "job-123", status: { in: ["QUEUED", "RUNNING"] } },
      data: {
        workerId: "worker-aca-1",
        queueJobId: "DOCUMENT_EXTRACTION_job-123",
      },
    });
  });

  it("skips metadata update cleanly on pre-Phase-15 schemas or transient DB errors", async () => {
    state.hasQueueCols = false;
    expect(await recordWorkerExecutionMetadata("job-123", "worker-1", "q-1")).toBe(false);
    expect(db.processingJob.updateMany).not.toHaveBeenCalled();

    state.hasQueueCols = true;
    db.processingJob.updateMany.mockRejectedValueOnce(new Error("transient timeout"));
    expect(await recordWorkerExecutionMetadata("job-123", "worker-1", "q-1")).toBe(false);
  });

  it("clears stale workerId when reconcileStrandedProcessingJobs re-queues a stranded job", async () => {
    const staleDate = new Date(Date.now() - 60 * 60 * 1000);
    db.processingJob.findMany.mockResolvedValueOnce([
      {
        id: "job-stale-worker",
        userId: "u-1",
        materialId: "mat-1",
        type: "EMBEDDING",
        status: "RUNNING",
        attempts: 0,
        maxAttempts: 3,
        createdAt: staleDate,
        startedAt: staleDate,
        updatedAt: staleDate,
      },
    ]);
    db.material.findUnique.mockResolvedValueOnce({ id: "mat-1", deletedAt: null });
    db.processingJob.updateMany.mockResolvedValueOnce({ count: 1 });

    const summary = await reconcileStrandedProcessingJobs();
    expect(summary.requeuedJobIds).toEqual(["job-stale-worker"]);
    expect(db.processingJob.updateMany).toHaveBeenCalledWith({
      where: { id: "job-stale-worker", status: "RUNNING", attempts: 0 },
      data: {
        status: "QUEUED",
        startedAt: null,
        workerId: null,
        attempts: 1,
        error: null,
      },
    });
  });
});
