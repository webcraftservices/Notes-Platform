import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  getProcessingQueueName,
  buildQueueJobId,
  PROCESSING_QUEUE_NAME,
} from "@/lib/queue/dispatcher";
import {
  getActiveJobIds,
  releaseIncompleteActiveJobsOnShutdown,
} from "@/lib/queue/worker";
import { db } from "@/lib/db";
import * as processingJobsMod from "@/lib/processing-jobs";

const rootDir = process.cwd();

describe("LIM-25 — Worker Autoscaling, KEDA Redis Metadata & Scale-Down Safety", () => {
  describe("Queue Naming & Canonical Redis Key Contracts", () => {
    it("resolves default queue name to zenote-processing-jobs", () => {
      expect(PROCESSING_QUEUE_NAME).toBe("zenote-processing-jobs");
      expect(getProcessingQueueName({})).toBe("zenote-processing-jobs");
    });

    it("respects BULLMQ_QUEUE_NAME override when provided", () => {
      expect(getProcessingQueueName({ BULLMQ_QUEUE_NAME: "custom-queue" })).toBe("custom-queue");
    });

    it("constructs canonical BullMQ underscore-delimited custom job IDs", () => {
      const queueJobId = buildQueueJobId("DOCUMENT_EXTRACTION", "job-xyz-123");
      expect(queueJobId).toBe("DOCUMENT_EXTRACTION_job-xyz-123");
      // Must not contain colon (:) which BullMQ rejects for non-repeatable custom IDs
      expect(queueJobId).not.toContain(":");
    });

    it("verifies canonical KEDA listName matches BullMQ wait list format", () => {
      const prefix = "bull";
      const queueName = getProcessingQueueName({});
      const expectedListName = `${prefix}:${queueName}:wait`;
      expect(expectedListName).toBe("bull:zenote-processing-jobs:wait");
    });
  });

  describe("Azure Container Apps Bicep Autoscaling Infrastructure Contracts", () => {
    const mainBicepPath = path.resolve(rootDir, "infra/azure/main.bicep");
    const bicepContent = fs.readFileSync(mainBicepPath, "utf8");

    it("defines configurable worker autoscaling parameters with safe bounds", () => {
      expect(bicepContent).toContain("param enableWorkerAutoscaling bool = true");
      expect(bicepContent).toContain("param workerScaleQueueLength int = 5");
      expect(bicepContent).toContain("param workerScalingPollingInterval int = 30");
      expect(bicepContent).toContain("param workerScalingCooldownPeriod int = 300");
      expect(bicepContent).toContain("param redisHostPort string = ''");
      expect(bicepContent).toContain("param redisEnableTls bool = true");
      expect(bicepContent).toContain("param redisAuthSecretRef string = 'upstash-redis-rest-token'");
      expect(bicepContent).toContain("param queueName string = 'zenote-processing-jobs'");
      expect(bicepContent).toContain("param queuePrefix string = 'bull'");
    });

    it("configures KEDA Redis List Length scaling rule matching Upstash TLS & secret auth", () => {
      expect(bicepContent).toContain("type: 'redis'");
      expect(bicepContent).toContain("address: redisHostPort");
      expect(bicepContent).toContain("listName: '${queuePrefix}:${queueName}:wait'");
      expect(bicepContent).toContain("listLength: string(workerScaleQueueLength)");
      expect(bicepContent).toContain("enableTLS: redisEnableTls ? 'true' : 'false'");
      expect(bicepContent).toContain("secretRef: redisAuthSecretRef");
      expect(bicepContent).toContain("triggerParameter: 'password'");
    });

    it("provides fallback CPU scaling conditionally only when redisHostPort is empty", () => {
      expect(bicepContent).toContain("var fallbackCpuScalingRule = (empty(redisHostPort) && enableWorkerAutoscaling)");
      expect(bicepContent).toContain("name: 'worker-cpu-scaling'");
      expect(bicepContent).toContain("type: 'cpu'");
      expect(bicepContent).toContain("type: 'Utilization'");
      expect(bicepContent).toContain("value: '75'");
    });

    it("enforces mutual exclusivity between KEDA Redis scaler and CPU fallback", () => {
      expect(bicepContent).toContain("var redisQueueScalingRule = (!empty(redisHostPort) && enableWorkerAutoscaling)");
      expect(bicepContent).toContain("var fallbackCpuScalingRule = (empty(redisHostPort) && enableWorkerAutoscaling)");
      expect(bicepContent).toContain("var workerScalingRules = concat(redisQueueScalingRule, fallbackCpuScalingRule)");
    });

    it("binds pollingInterval and cooldownPeriod to workerApp scale block", () => {
      expect(bicepContent).toContain("pollingInterval: enableWorkerAutoscaling ? workerScalingPollingInterval : null");
      expect(bicepContent).toContain("cooldownPeriod: enableWorkerAutoscaling ? workerScalingCooldownPeriod : null");
      expect(bicepContent).toContain("rules: !empty(workerScalingRules) ? workerScalingRules : null");
    });
  });

  describe("Scale-Down & Watchdog Active Job Interruption Safety", () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it("returns empty array when no jobs are actively processing", () => {
      const active = getActiveJobIds();
      expect(Array.isArray(active)).toBe(true);
      expect(active.length).toBe(0);
    });

    it("returns 0 and does not touch database when no active jobs exist on shutdown", async () => {
      const count = await releaseIncompleteActiveJobsOnShutdown();
      expect(count).toBe(0);
    });

    it("atomically resets active jobs from RUNNING to QUEUED, clearing workerId and notifying listeners", async () => {
      const updateManySpy = vi.spyOn(db.processingJob, "updateMany").mockResolvedValue({ count: 2 });
      const notifySpy = vi.spyOn(processingJobsMod, "notifyJobStatusChange").mockImplementation(() => {});

      // Simulate an active job in worker state
      const globalState = (globalThis as unknown as Record<symbol, { activeJobIds?: Set<string> }>)[
        Symbol.for("zenote.queue.workerRuntimeState")
      ];
      if (globalState && globalState.activeJobIds) {
        globalState.activeJobIds.add("job-active-1");
        globalState.activeJobIds.add("job-active-2");
      }

      try {
        const released = await releaseIncompleteActiveJobsOnShutdown();
        expect(released).toBe(2);
        expect(updateManySpy).toHaveBeenCalledWith({
          where: {
            id: { in: ["job-active-1", "job-active-2"] },
            status: "RUNNING",
          },
          data: {
            status: "QUEUED",
            startedAt: null,
            workerId: null,
          },
        });

        expect(notifySpy).toHaveBeenCalledWith({
          jobId: "job-active-1",
          status: "QUEUED",
          progress: 0,
        });
        expect(notifySpy).toHaveBeenCalledWith({
          jobId: "job-active-2",
          status: "QUEUED",
          progress: 0,
        });
      } finally {
        if (globalState && globalState.activeJobIds) {
          globalState.activeJobIds.clear();
        }
      }
    });

    it("catches and recovers from database errors during shutdown release without throwing", async () => {
      vi.spyOn(db.processingJob, "updateMany").mockRejectedValue(new Error("DB connection lost during shutdown"));

      const globalState = (globalThis as unknown as Record<symbol, { activeJobIds?: Set<string> }>)[
        Symbol.for("zenote.queue.workerRuntimeState")
      ];
      if (globalState && globalState.activeJobIds) {
        globalState.activeJobIds.add("job-fault-1");
      }

      try {
        const released = await releaseIncompleteActiveJobsOnShutdown();
        expect(released).toBe(0);
      } finally {
        if (globalState && globalState.activeJobIds) {
          globalState.activeJobIds.clear();
        }
      }
    });

    it("releases incomplete active jobs if stopProcessingWorker finishes with active jobs", async () => {
      const { stopProcessingWorker } = await import("@/lib/queue/worker");
      const updateManySpy = vi.spyOn(db.processingJob, "updateMany").mockResolvedValue({ count: 1 });

      const globalState = (globalThis as unknown as Record<symbol, { activeJobIds?: Set<string> }>)[
        Symbol.for("zenote.queue.workerRuntimeState")
      ];
      if (globalState && globalState.activeJobIds) {
        globalState.activeJobIds.add("job-orphaned-1");
      }

      try {
        await stopProcessingWorker();
        expect(updateManySpy).toHaveBeenCalledWith({
          where: {
            id: { in: ["job-orphaned-1"] },
            status: "RUNNING",
          },
          data: {
            status: "QUEUED",
            startedAt: null,
            workerId: null,
          },
        });
      } finally {
        if (globalState && globalState.activeJobIds) {
          globalState.activeJobIds.clear();
        }
      }
    });
  });

  describe("Reconciliation Grace Window for Shutdown-Requeued Jobs", () => {
    it("grants a 30-second grace window to newly requeued jobs (updatedAt > createdAt) even if createdAt is old", async () => {
      const { reconcileStrandedProcessingJobs } = await import("@/lib/queue/reconciliation");
      const schemaCompat = await import("@/lib/schema-compat");
      vi.spyOn(schemaCompat, "hasProcessingJobQueueColumns").mockResolvedValue(true);
      vi.spyOn(db.material, "findMany").mockResolvedValue([]);

      const oldCreatedAt = new Date(Date.now() - 600_000); // 10 minutes ago
      const recentUpdatedAt = new Date(Date.now() - 5_000); // 5 seconds ago (requeued on shutdown)

      vi.spyOn(db.processingJob, "findMany").mockResolvedValue([
        {
          id: "job-requeued-fresh",
          userId: "user-1",
          materialId: null,
          type: "DOCUMENT_EXTRACTION",
          status: "QUEUED",
          createdAt: oldCreatedAt,
          updatedAt: recentUpdatedAt,
          attempts: 0,
          maxAttempts: 3,
          startedAt: null,
        },
      ] as any);

      const updateManySpy = vi.spyOn(db.processingJob, "updateMany").mockResolvedValue({ count: 0 });

      const summary = await reconcileStrandedProcessingJobs({ queuedStrandedAfterMs: 30_000 });
      // Should NOT be swept because updatedAt is only 5s old (< 30s grace window)
      expect(summary.requeuedJobs).toBe(0);
      expect(updateManySpy).not.toHaveBeenCalled();
    });

    it("sweeps requeued jobs once their 30-second grace window expires", async () => {
      const { reconcileStrandedProcessingJobs } = await import("@/lib/queue/reconciliation");
      const schemaCompat = await import("@/lib/schema-compat");
      vi.spyOn(schemaCompat, "hasProcessingJobQueueColumns").mockResolvedValue(true);
      vi.spyOn(db.material, "findMany").mockResolvedValue([]);

      const oldCreatedAt = new Date(Date.now() - 600_000);
      const expiredUpdatedAt = new Date(Date.now() - 45_000); // 45 seconds ago (> 30s cutoff)

      vi.spyOn(db.processingJob, "findMany").mockResolvedValue([
        {
          id: "job-requeued-expired",
          userId: "user-1",
          materialId: null,
          type: "DOCUMENT_EXTRACTION",
          status: "QUEUED",
          createdAt: oldCreatedAt,
          updatedAt: expiredUpdatedAt,
          attempts: 0,
          maxAttempts: 3,
          startedAt: null,
        },
      ] as any);

      vi.spyOn(db.processingJob, "updateMany").mockResolvedValue({ count: 1 });

      const summary = await reconcileStrandedProcessingJobs({ queuedStrandedAfterMs: 30_000 });
      expect(summary.requeuedJobs).toBe(1);
      expect(summary.requeuedJobIds).toContain("job-requeued-expired");
    });
  });
});
