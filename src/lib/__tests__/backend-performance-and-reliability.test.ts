import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const mockStartupState = vi.hoisted(() => ({
  events: [] as string[],
  dbReachable: true,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    checkDatabaseConnectivity: vi.fn(async () => {
      mockStartupState.events.push("db_ping");
      return mockStartupState.dbReachable;
    }),
  };
});

vi.mock("@/lib/queue/worker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queue/worker")>();
  return {
    ...actual,
    startMaintenanceSchedulers: vi.fn(() => {
      mockStartupState.events.push("start_schedulers");
    }),
    runStartupReconciliationPass: vi.fn(async () => {
      mockStartupState.events.push("reconciliation");
    }),
  };
});

vi.mock("@/lib/document-extraction", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/document-extraction")>();
  return {
    ...actual,
    recoverPersistedDocumentExtractionJobs: vi.fn(async () => {
      mockStartupState.events.push("extraction_recovery");
      return 0;
    }),
  };
});

import { resolveRuntimeDatabaseUrl } from "@/lib/db";
import { attachServerTiming, createPhaseTimer, isPerfLoggingEnabled } from "@/lib/observability/perf";
import {
  dispatchProcessingJob,
  setProcessingQueueForTests,
} from "@/lib/queue/dispatcher";
import {
  _resetEmbeddedWorkerStateForTesting,
  isEmbeddedWorkerReady,
  setEmbeddedWorkerState,
} from "@/lib/queue/worker-state";
import { runSequentialStartupRecovery } from "@/lib/queue/startup-recovery";

describe("Backend Performance, Dispatch Reliability, Startup Sequencing & DB URL Support", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    mockStartupState.events = [];
    mockStartupState.dbReachable = true;
    setProcessingQueueForTests(null);
    _resetEmbeddedWorkerStateForTesting();
  });

  afterEach(() => {
    process.env = originalEnv;
    setProcessingQueueForTests(null);
    _resetEmbeddedWorkerStateForTesting();
  });

  describe("Queue dispatch & embedded worker de-duplication", () => {
    it("skips duplicate in-process execution when BullMQ enqueue succeeds and embedded worker is active and Redis-ready", async () => {
      delete process.env.BULLMQ_DEDICATED_WORKER;
      delete process.env.BULLMQ_EMBEDDED_WORKER;
      const mockQueue = {
        getJob: vi.fn().mockResolvedValue(null),
        add: vi.fn().mockResolvedValue({ id: "DOCUMENT_EXTRACTION_job-dedupe-1" }),
      };
      setProcessingQueueForTests(mockQueue as never);
      setEmbeddedWorkerState({
        isActive: () => true,
        isDraining: () => false,
        isRedisReady: () => true,
      });
      expect(isEmbeddedWorkerReady()).toBe(true);

      const inProcessCalls: string[] = [];
      const docRes = await dispatchProcessingJob("job-dedupe-1", "DOCUMENT_EXTRACTION", {
        inProcessRunner: (id) => {
          inProcessCalls.push(id);
        },
      });
      const embRes = await dispatchProcessingJob("job-emb-1", "EMBEDDING", {
        inProcessRunner: (id) => {
          inProcessCalls.push(id);
        },
      });

      expect(docRes.mode).toBe("bullmq");
      expect(embRes.mode).toBe("bullmq");
      expect(mockQueue.add).toHaveBeenCalledTimes(2);
      expect(inProcessCalls).toEqual([]);
    });

    it("falls back to in-process execution even when queue.add succeeds if embedded worker is absent, draining, or Redis-unready", async () => {
      delete process.env.BULLMQ_DEDICATED_WORKER;
      delete process.env.BULLMQ_EMBEDDED_WORKER;
      const mockQueue = {
        getJob: vi.fn().mockResolvedValue(null),
        add: vi.fn().mockResolvedValue({ id: "EMBEDDING_job-fallback-unready" }),
      };
      setProcessingQueueForTests(mockQueue as never);
      setEmbeddedWorkerState({
        isActive: () => true,
        isDraining: () => false,
        isRedisReady: () => false,
      });

      const ran: string[] = [];
      const res = await dispatchProcessingJob("job-fallback-unready", "EMBEDDING", {
        inProcessRunner: (id) => {
          ran.push(id);
        },
      });

      expect(res.mode).toBe("bullmq");
      expect(ran).toEqual(["job-fallback-unready"]);

      setEmbeddedWorkerState({
        isActive: () => true,
        isDraining: () => true,
        isRedisReady: () => true,
      });
      await dispatchProcessingJob("job-fallback-draining", "DOCUMENT_EXTRACTION", {
        inProcessRunner: (id) => {
          ran.push(id);
        },
      });
      expect(ran).toEqual(["job-fallback-unready", "job-fallback-draining"]);
    });

    it("never spawns in-process execution on enqueue success in BULLMQ_DEDICATED_WORKER=true mode", async () => {
      process.env.BULLMQ_DEDICATED_WORKER = "true";
      const mockQueue = {
        getJob: vi.fn().mockResolvedValue(null),
        add: vi.fn().mockResolvedValue({ id: "DOCUMENT_EXTRACTION_job-dedicated" }),
      };
      setProcessingQueueForTests(mockQueue as never);

      const ran: string[] = [];
      const res = await dispatchProcessingJob("job-dedicated", "DOCUMENT_EXTRACTION", {
        inProcessRunner: (id) => {
          ran.push(id);
        },
      });
      expect(res.mode).toBe("bullmq");
      expect(ran).toEqual([]);
    });
  });

  describe("Startup recovery & reconciliation sequencing", () => {
    it("sequences DB ping -> maintenance schedulers -> startup reconciliation -> extraction recovery in strict serial order", async () => {
      const outcome = await runSequentialStartupRecovery({
        runExtractionRecovery: true,
        runMaintenance: true,
        settleDelayMs: 0,
      });

      expect(outcome).toEqual({
        dbReachable: true,
        ranReconciliation: true,
        ranExtractionRecovery: true,
      });
      expect(mockStartupState.events).toEqual([
        "db_ping",
        "start_schedulers",
        "reconciliation",
        "extraction_recovery",
      ]);
    });

    it("avoids parallel reconciliation bursts when DB is unreachable at startup, delegating to bounded extraction recovery", async () => {
      mockStartupState.dbReachable = false;
      const logSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const outcome = await runSequentialStartupRecovery({
        runExtractionRecovery: true,
        runMaintenance: true,
        settleDelayMs: 0,
      });

      expect(outcome).toEqual({
        dbReachable: false,
        ranReconciliation: false,
        ranExtractionRecovery: true,
      });
      expect(mockStartupState.events).toEqual([
        "db_ping",
        "start_schedulers",
        "extraction_recovery",
      ]);
      logSpy.mockRestore();
    });
  });

  describe("Minimal performance instrumentation", () => {
    it("records bounded monotonic phases, attaches Server-Timing headers, and redacts sensitive context", async () => {
      process.env.ZENOTE_PERF_LOG = "true";
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const timer = createPhaseTimer("materials.test");
      await timer.measure("Auth Check!", async () => "ok");
      for (let i = 0; i < 25; i++) {
        timer.record(`extra_phase_${i}`, 1.25);
      }

      const phases = timer.getPhases();
      expect(Object.keys(phases).length).toBeLessThanOrEqual(16);
      expect(phases.auth_check).toBeGreaterThanOrEqual(0);

      const res = attachServerTiming(NextResponse.json({ ok: true }), timer);
      expect(res.headers.get("Server-Timing")).toContain("auth_check;dur=");
      expect(res.headers.get("Server-Timing")).toContain("total;dur=");

      timer.emit({
        apiKey: "super-secret-value",
        url: "postgresql://user:secretpass@host.example/db",
        materialType: "PDF",
      });

      expect(logSpy).toHaveBeenCalledTimes(1);
      const serialized = String(logSpy.mock.calls[0]?.[0] ?? "") + JSON.stringify(logSpy.mock.calls[0] ?? []);
      expect(serialized).not.toContain("super-secret-value");
      expect(serialized).not.toContain("secretpass");

      process.env.ZENOTE_PERF_LOG = "false";
      expect(isPerfLoggingEnabled()).toBe(false);
      logSpy.mockRestore();
    });
  });

  describe("Runtime database URL timeout/pool support", () => {
    it("preserves existing Neon pooler params and applies explicit positive integer overrides only when unset", () => {
      const baseUrl = "postgresql://user:pass@ep-demo-pooler.aws.neon.tech/neondb?sslmode=require&pgbouncer=true";
      expect(resolveRuntimeDatabaseUrl(baseUrl, {})).toBe(baseUrl);

      const withOverrides = resolveRuntimeDatabaseUrl(baseUrl, {
        PRISMA_CONNECT_TIMEOUT_SECONDS: "10",
        PRISMA_POOL_TIMEOUT_SECONDS: "20",
        PRISMA_CONNECTION_LIMIT: "5",
      });
      const parsed = new URL(withOverrides!);
      expect(parsed.searchParams.get("pgbouncer")).toBe("true");
      expect(parsed.searchParams.get("connect_timeout")).toBe("10");
      expect(parsed.searchParams.get("pool_timeout")).toBe("20");
      expect(parsed.searchParams.get("connection_limit")).toBe("5");

      // Does not overwrite an already-explicit param or apply invalid values
      const alreadyHasConnect = `${baseUrl}&connect_timeout=5`;
      const preserved = resolveRuntimeDatabaseUrl(alreadyHasConnect, {
        PRISMA_CONNECT_TIMEOUT_SECONDS: "99",
        PRISMA_POOL_TIMEOUT_SECONDS: "-3",
      });
      const parsedPreserved = new URL(preserved!);
      expect(parsedPreserved.searchParams.get("connect_timeout")).toBe("5");
      expect(parsedPreserved.searchParams.has("pool_timeout")).toBe(false);
    });
  });

  describe("Process-wide embedded worker state across isolated module loads", () => {
    it("shares embedded worker readiness and queue dispatcher singleton state across vi.resetModules()", async () => {
      setEmbeddedWorkerState({
        isActive: () => true,
        isDraining: () => false,
        isRedisReady: () => true,
      });

      const mockQueue = {
        getJob: vi.fn().mockResolvedValue(null),
        add: vi.fn().mockResolvedValue({ id: "DOCUMENT_EXTRACTION_job-cross-module" }),
      };
      setProcessingQueueForTests(mockQueue as never);

      vi.resetModules();

      const reloadedWorkerState = await import("@/lib/queue/worker-state");
      const reloadedDispatcher = await import("@/lib/queue/dispatcher");

      expect(reloadedWorkerState.isEmbeddedWorkerRegistered()).toBe(true);
      expect(reloadedWorkerState.isEmbeddedWorkerReady()).toBe(true);
      expect(reloadedDispatcher.getProcessingQueue()).toBe(mockQueue);

      const inProcessCalls: string[] = [];
      const res = await reloadedDispatcher.dispatchProcessingJob(
        "job-cross-module",
        "DOCUMENT_EXTRACTION",
        {
          inProcessRunner: (id) => {
            inProcessCalls.push(id);
          },
        }
      );

      expect(res.mode).toBe("bullmq");
      expect(mockQueue.add).toHaveBeenCalledTimes(1);
      expect(inProcessCalls).toEqual([]);

      reloadedWorkerState._resetEmbeddedWorkerStateForTesting();
      reloadedDispatcher.setProcessingQueueForTests(null);
      expect(isEmbeddedWorkerReady()).toBe(false);
    });
  });
});
