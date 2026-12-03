/**
 * Hermetic regression suite for Isolated Single-Job Embedding Recovery.
 *
 * Strictly offline: mocks Prisma DB, in-memory Redis (supporting atomic NX PX
 * and compare-and-del / compare-and-pexpire Lua scripts), BullMQ Queue/Job,
 * and AzureOpenAI SDK. Never touches live Postgres, Redis, R2, or Azure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnrecoverableError } from "bullmq";
import { Prisma } from "@prisma/client";
import {
  COMPARE_AND_DELETE_LOCK_LUA,
  COMPARE_AND_PEXPIRE_LOCK_LUA,
  executeIsolatedEmbeddingRecovery,
  inspectStrandedEmbeddingRecoveryPreflight,
  IsolatedRecoveryError,
  parseRecoveryCliArgs,
  STRANDED_EMBEDDING_RECOVERY_ALLOWLIST,
  validateRecoveryTargetAllowlist,
  type RecoveryDbClient,
  type RecoveryDbJobRow,
  type RecoveryDbMaterialRow,
  type RecoveryQueueJobLike,
  type RecoveryQueueLike,
  type RecoveryRedisClient,
} from "@/lib/queue/isolated-embedding-recovery";

const bullmqSpies = vi.hoisted(() => ({
  workerConstructed: vi.fn(),
}));
const maintenanceSpies = vi.hoisted(() => ({
  reconcileStrandedProcessingJobs: vi.fn(),
  retryPendingOrphanStorageCleanups: vi.fn(),
  dispatchProcessingJob: vi.fn(),
  startMaintenanceSchedulers: vi.fn(),
}));
const sideServiceSpies = vi.hoisted(() => ({
  getAIService: vi.fn(),
  getSpeechService: vi.fn(),
  runDocumentExtractionJob: vi.fn(),
  runTranscriptionJob: vi.fn(),
  runNoteGenerationJob: vi.fn(),
  runGoogleImportJob: vi.fn(),
}));
const azureCreateMock = vi.hoisted(() => vi.fn());

vi.mock("bullmq", async () => {
  const actual = await vi.importActual<typeof import("bullmq")>("bullmq");
  return {
    ...actual,
    Worker: class MockWorker {
      constructor(...args: unknown[]) {
        bullmqSpies.workerConstructed(...args);
      }
    },
  };
});

vi.mock("@/lib/queue/reconciliation", () => ({
  reconcileStrandedProcessingJobs: maintenanceSpies.reconcileStrandedProcessingJobs,
}));
vi.mock("@/lib/services/storage-cleanup", () => ({
  retryPendingOrphanStorageCleanups: maintenanceSpies.retryPendingOrphanStorageCleanups,
}));
vi.mock("@/lib/queue/dispatcher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queue/dispatcher")>();
  return {
    ...actual,
    dispatchProcessingJob: maintenanceSpies.dispatchProcessingJob,
  };
});
vi.mock("@/lib/services/ai", () => ({ getAIService: sideServiceSpies.getAIService }));
vi.mock("@/lib/services/speech", () => ({ getSpeechService: sideServiceSpies.getSpeechService }));
vi.mock("@/lib/document-extraction", () => ({ runDocumentExtractionJob: sideServiceSpies.runDocumentExtractionJob }));
vi.mock("@/lib/transcription", () => ({ runTranscriptionJob: sideServiceSpies.runTranscriptionJob }));
vi.mock("@/lib/note-generation", () => ({ runNoteGenerationJob: sideServiceSpies.runNoteGenerationJob }));
vi.mock("@/lib/google-import", () => ({ runGoogleImportJob: sideServiceSpies.runGoogleImportJob }));

const VALID_AZURE_ENV: Record<string, string> = {
  EMBEDDING_PROVIDER: "azure",
  AZURE_OPENAI_ENDPOINT: "https://zenote-test.openai.azure.com",
  AZURE_OPENAI_API_KEY: "test-azure-opaque-key-0123456789abcdef",
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "text-embedding-3-small",
  AZURE_OPENAI_API_VERSION: "2024-06-01",
  AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-3-small",
};

const TARGET_JOB_ID = STRANDED_EMBEDDING_RECOVERY_ALLOWLIST.jobId;
const TARGET_MATERIAL_ID = STRANDED_EMBEDDING_RECOVERY_ALLOWLIST.expectedMaterialId;
const TARGET_OWNER_ID = STRANDED_EMBEDDING_RECOVERY_ALLOWLIST.expectedOwnerId;
const TARGET_WORKSPACE_ID = STRANDED_EMBEDDING_RECOVERY_ALLOWLIST.expectedWorkspaceId;
const NOW_MS = Date.parse("2026-11-28T13:00:00.000Z");

class InMemoryRedisMock implements RecoveryRedisClient {
  store = new Map<string, { value: string; expiresAtMs: number }>();
  nowFn: () => number;

  constructor(nowFn = () => Date.now()) {
    this.nowFn = nowFn;
  }

  private prune(key: string) {
    const entry = this.store.get(key);
    if (entry && entry.expiresAtMs <= this.nowFn()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string): Promise<string | null> {
    return this.prune(key)?.value ?? null;
  }

  async set(key: string, value: string, _px: "PX", ttlMs: number, _nx: "NX"): Promise<"OK" | null> {
    if (this.prune(key)) return null;
    this.store.set(key, { value, expiresAtMs: this.nowFn() + ttlMs });
    return "OK";
  }

  async pttl(key: string): Promise<number> {
    const entry = this.prune(key);
    if (!entry) return -2;
    return Math.max(0, entry.expiresAtMs - this.nowFn());
  }

  async eval(script: string, _numKeys: number, ...args: string[]): Promise<unknown> {
    const [key, token, ttlStr] = args;
    if (!key || !token) return 0;
    const entry = this.prune(key);
    if (!entry || entry.value !== token) return 0;

    if (script === COMPARE_AND_DELETE_LOCK_LUA) {
      this.store.delete(key);
      return 1;
    }
    if (script === COMPARE_AND_PEXPIRE_LOCK_LUA) {
      const ttl = Number(ttlStr);
      entry.expiresAtMs = this.nowFn() + (Number.isFinite(ttl) ? ttl : 120_000);
      return 1;
    }
    return 0;
  }
}

function makeTargetJob(overrides: Partial<RecoveryDbJobRow> = {}): RecoveryDbJobRow {
  return {
    id: TARGET_JOB_ID,
    userId: TARGET_OWNER_ID,
    materialId: TARGET_MATERIAL_ID,
    type: "EMBEDDING",
    status: "RUNNING",
    progress: 0,
    attempts: 0,
    maxAttempts: 3,
    workerId: null,
    queueJobId: null,
    error: null,
    createdAt: new Date("2026-11-27T10:43:54.751Z"),
    updatedAt: new Date("2026-11-27T13:37:15.471Z"),
    startedAt: new Date("2026-11-27T10:44:01.424Z"),
    completedAt: null,
    ...overrides,
  };
}

function makeTargetMaterial(overrides: Partial<RecoveryDbMaterialRow> = {}): RecoveryDbMaterialRow {
  return {
    id: TARGET_MATERIAL_ID,
    ownerId: TARGET_OWNER_ID,
    workspaceId: TARGET_WORKSPACE_ID,
    groupId: null,
    type: "PDF",
    status: "READY",
    deletedAt: null,
    extractedText: "Extracted PDF lecture text explaining consensus algorithms cleanly.",
    extractedPages: [{ pageNumber: 1, text: "Page one content on distributed systems." }],
    group: null,
    subject: { deletedAt: null },
    chapter: { deletedAt: null, subject: { deletedAt: null } },
    topic: null,
    ...overrides,
  };
}

interface HarnessState {
  job: RecoveryDbJobRow | null;
  material: RecoveryDbMaterialRow | null;
  materialChunks: Array<{ materialId: string; content: string; hasEmbedding: boolean }>;
  unrelatedActiveJobs: number;
  queueState: string | null;
  queueCounts: Record<string, number>;
  failUpdateCas: boolean;
  extendLockResult: number;
  queueSettleError: Error | null;
  moveToCompletedCalls: Array<{ returnValue: unknown; token: string; fetchNext?: boolean }>;
  moveToFailedCalls: Array<{ err: Error; token: string; fetchNext?: boolean }>;
  removeCalled: boolean;
}

function createHarness(initial: Partial<HarnessState> = {}) {
  const state: HarnessState = {
    job: makeTargetJob(),
    material: makeTargetMaterial(),
    materialChunks: [],
    unrelatedActiveJobs: 0,
    queueState: "active",
    queueCounts: { waiting: 0, active: 1, delayed: 0, prioritized: 0 },
    failUpdateCas: false,
    extendLockResult: 1,
    queueSettleError: null,
    moveToCompletedCalls: [],
    moveToFailedCalls: [],
    removeCalled: false,
    ...initial,
  };

  const redis = new InMemoryRedisMock(() => NOW_MS);

  const db: RecoveryDbClient = {
    processingJob: {
      findUnique: vi.fn(async ({ where }) => (state.job && state.job.id === where.id ? { ...state.job } : null)),
      updateMany: vi.fn(async ({ where, data }) => {
        if (state.failUpdateCas || !state.job || state.job.id !== where.id) return { count: 0 };
        if (where.status && typeof where.status === "string" && state.job.status !== where.status) return { count: 0 };
        if (
          where.status &&
          typeof where.status === "object" &&
          Array.isArray((where.status as { in?: string[] }).in) &&
          !(where.status as { in: string[] }).in.includes(state.job.status)
        ) {
          return { count: 0 };
        }
        if (where.attempts !== undefined && state.job.attempts !== where.attempts) return { count: 0 };
        state.job = { ...state.job, ...(data as Partial<RecoveryDbJobRow>) };
        return { count: 1 };
      }),
      count: vi.fn(async () => state.unrelatedActiveJobs),
    },
    material: {
      findUnique: vi.fn(async ({ where }) =>
        state.material && state.material.id === where.id ? { ...state.material } : null
      ),
    },
    materialChunk: {
      count: vi.fn(async ({ where }) => state.materialChunks.filter((c) => c.materialId === where.materialId).length),
    },
    $queryRaw: vi.fn(async () => [
      {
        count: state.materialChunks.filter(
          (c) => c.materialId === state.material?.id && c.hasEmbedding
        ).length,
      },
    ]) as unknown as RecoveryDbClient["$queryRaw"],
  };

  const queueJob: RecoveryQueueJobLike | null =
    state.queueState === null
      ? null
      : {
          id: `EMBEDDING_${TARGET_JOB_ID}`,
          name: "EMBEDDING",
          data: { jobId: TARGET_JOB_ID, type: "EMBEDDING" },
          attemptsMade: 0,
          opts: { attempts: 3 },
          getState: vi.fn(async () => state.queueState ?? "unknown"),
          extendLock: vi.fn(async () => state.extendLockResult),
          moveToCompleted: vi.fn(async (returnValue, token, fetchNext) => {
            if (state.queueSettleError) throw state.queueSettleError;
            state.moveToCompletedCalls.push({ returnValue, token, fetchNext });
            state.queueState = "completed";
          }),
          moveToFailed: vi.fn(async (err, token, fetchNext) => {
            if (state.queueSettleError) throw state.queueSettleError;
            state.moveToFailedCalls.push({ err, token, fetchNext });
            state.queueState = "failed";
          }),
        };

  const queue: RecoveryQueueLike = {
    name: "zenote-processing-jobs",
    opts: { prefix: "bull" },
    getJob: vi.fn(async (id) => (id === `EMBEDDING_${TARGET_JOB_ID}` ? queueJob : null)),
    getJobCounts: vi.fn(async () => state.queueCounts),
  };

  const defaultRunEmbedding = vi.fn(async (id: string) => {
    if (!state.job || state.job.id !== id || state.job.status !== "QUEUED") return;
    state.job.status = "SUCCEEDED";
    state.job.completedAt = new Date(NOW_MS);
    state.job.progress = 100;
    state.materialChunks = [
      ...state.materialChunks.filter((c) => c.materialId !== TARGET_MATERIAL_ID),
      { materialId: TARGET_MATERIAL_ID, content: "Page one content on distributed systems.", hasEmbedding: true },
    ];
  });

  return { state, redis, db, queue, queueJob, defaultRunEmbedding };
}

describe("Isolated Single-Job Embedding Recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Authorization, CLI parsing & target validation", () => {
    it("rejects missing, malformed, multiple, wildcard, batch, and unconfirmed CLI arguments", () => {
      expect(() => parseRecoveryCliArgs([])).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs(["--job-id="])).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs(["--job-id", "bad id!"])).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs(["--job-id=all"])).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs(["--job-id=4-pBds*"])).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs(["--job-id=a,b"])).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, "--all"])).toThrow(IsolatedRecoveryError);
      expect(() =>
        parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, `--job-id=${TARGET_JOB_ID}`])
      ).toThrow(IsolatedRecoveryError);
      expect(() =>
        parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, "--preflight", "--execute"])
      ).toThrow(IsolatedRecoveryError);
      expect(() => parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, "--execute"])).toThrow(IsolatedRecoveryError);
      expect(() =>
        parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, "--execute", `--confirm-job-id=${TARGET_JOB_ID}`])
      ).toThrow(IsolatedRecoveryError);
      expect(() =>
        parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, "--unknown-flag"])
      ).toThrow(IsolatedRecoveryError);

      const preflightArgs = parseRecoveryCliArgs([`--job-id=${TARGET_JOB_ID}`, "--preflight", "--json"]);
      expect(preflightArgs).toEqual({
        jobId: TARGET_JOB_ID,
        mode: "preflight",
        confirmJobId: undefined,
        confirmMaterialId: undefined,
        json: true,
      });
    });

    it("rejects unexpected job IDs and unexpected material IDs against the recovery allowlist", () => {
      expect(() => validateRecoveryTargetAllowlist("different-job-id-123456")).toThrow(/allowlist/i);
      expect(() =>
        validateRecoveryTargetAllowlist(TARGET_JOB_ID, STRANDED_EMBEDDING_RECOVERY_ALLOWLIST, "wrong-mat")
      ).toThrow(/material/i);
    });

    it("fails closed in preflight on wrong type, wrong/deleted/unready material, bad ownership, terminal or non-stale job, retry limit, or invalid Azure config", async () => {
      const scenarios: Array<{ label: string; mutate: (h: ReturnType<typeof createHarness>) => void; env?: Record<string, string | undefined>; expectedBlocker: RegExp }> = [
        { label: "missing job", mutate: (h) => { h.state.job = null; }, expectedBlocker: /does not exist/i },
        { label: "wrong job type", mutate: (h) => { h.state.job = makeTargetJob({ type: "TRANSCRIPTION" }); }, expectedBlocker: /type/i },
        { label: "wrong material id", mutate: (h) => { h.state.job = makeTargetJob({ materialId: "other-mat" }); }, expectedBlocker: /unexpected materialId/i },
        { label: "wrong user id", mutate: (h) => { h.state.job = makeTargetJob({ userId: "other-user" }); }, expectedBlocker: /userId/i },
        { label: "completed job", mutate: (h) => { h.state.job = makeTargetJob({ status: "SUCCEEDED" }); }, expectedBlocker: /SUCCEEDED/i },
        { label: "cancelled job", mutate: (h) => { h.state.job = makeTargetJob({ status: "CANCELLED" }); }, expectedBlocker: /CANCELLED/i },
        { label: "failed job", mutate: (h) => { h.state.job = makeTargetJob({ status: "FAILED" }); }, expectedBlocker: /FAILED/i },
        { label: "non-stale RUNNING job", mutate: (h) => { h.state.job = makeTargetJob({ startedAt: new Date(NOW_MS - 60_000) }); }, expectedBlocker: /stale/i },
        { label: "retry limit exhausted", mutate: (h) => { h.state.job = makeTargetJob({ attempts: 3, maxAttempts: 3 }); }, expectedBlocker: /retry budget/i },
        { label: "wrong material type", mutate: (h) => { h.state.material = makeTargetMaterial({ type: "AUDIO" }); }, expectedBlocker: /Material type/i },
        { label: "material not READY", mutate: (h) => { h.state.material = makeTargetMaterial({ status: "PROCESSING" }); }, expectedBlocker: /Material status/i },
        { label: "deleted material", mutate: (h) => { h.state.material = makeTargetMaterial({ deletedAt: new Date() }); }, expectedBlocker: /soft-deleted/i },
        { label: "deleted ancestor topic", mutate: (h) => { h.state.material = makeTargetMaterial({ topic: { deletedAt: new Date() } }); }, expectedBlocker: /soft-deleted/i },
        { label: "missing extracted content", mutate: (h) => { h.state.material = makeTargetMaterial({ extractedPages: null, extractedText: "   " }); }, expectedBlocker: /neither extractedPages nor extractedText/i },
        { label: "ownership mismatch", mutate: (h) => { h.state.material = makeTargetMaterial({ ownerId: "intruder" }); }, expectedBlocker: /ownership/i },
        { label: "wrong provider", mutate: () => {}, env: { ...VALID_AZURE_ENV, EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-key" }, expectedBlocker: /must be "azure"/i },
        { label: "invalid azure config", mutate: () => {}, env: { ...VALID_AZURE_ENV, AZURE_OPENAI_ENDPOINT: "https://your-resource.openai.azure.com/" }, expectedBlocker: /placeholder/i },
      ];

      for (const s of scenarios) {
        const h = createHarness();
        s.mutate(h);
        const report = await inspectStrandedEmbeddingRecoveryPreflight(
          { jobId: TARGET_JOB_ID },
          { db: h.db, redis: h.redis, queue: h.queue, env: s.env ?? VALID_AZURE_ENV, nowMs: () => NOW_MS }
        );
        expect(report.ready, s.label).toBe(false);
        expect(report.blockers.some((b) => s.expectedBlocker.test(b)), `${s.label}: ${report.blockers.join("; ")}`).toBe(true);
      }
    });
  });

  describe("Concurrency & Redis lock safety", () => {
    it("prevents concurrent execution when recovery lock is already held and preserves other owner locks", async () => {
      const h = createHarness();
      const recoveryLockKey = `zenote:recovery:lock:zenote-processing-jobs:${TARGET_JOB_ID}`;
      await h.redis.set(recoveryLockKey, "other-owner-token", "PX", 60_000, "NX");

      const res = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: h.db, redis: h.redis, queue: h.queue, runEmbedding: h.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );

      expect(res.ok).toBe(false);
      expect(res.status).toBe("BLOCKED");
      expect(h.defaultRunEmbedding).not.toHaveBeenCalled();
      expect(await h.redis.get(recoveryLockKey)).toBe("other-owner-token");
    });

    it("fails closed if BullMQ active lock is held by another worker or lost in a race, without deleting foreign locks", async () => {
      const h = createHarness();
      const bullLockKey = `bull:zenote-processing-jobs:EMBEDDING_${TARGET_JOB_ID}:lock`;
      await h.redis.set(bullLockKey, "live-worker-lock", "PX", 60_000, "NX");

      const res = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: h.db, redis: h.redis, queue: h.queue, runEmbedding: h.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );

      expect(res.ok).toBe(false);
      expect(res.status).toBe("BLOCKED");
      expect(h.defaultRunEmbedding).not.toHaveBeenCalled();
      expect(await h.redis.get(bullLockKey)).toBe("live-worker-lock");

      // Race condition: preflight sees no lock, then SET NX sees another worker acquire BullMQ lock right after
      const hRace = createHarness();
      const origSet = hRace.redis.set.bind(hRace.redis);
      vi.spyOn(hRace.redis, "set").mockImplementation(async (k, v, px, ttl, nx) => {
        if (k === bullLockKey) {
          await origSet(k, "concurrent-worker-token", px, ttl, nx);
          return null;
        }
        return origSet(k, v, px, ttl, nx);
      });

      const raceRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: hRace.db, redis: hRace.redis, queue: hRace.queue, runEmbedding: hRace.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );
      expect(raceRes.ok).toBe(false);
      expect(raceRes.status).toBe("ABORTED");
      expect(await hRace.redis.get(bullLockKey)).toBe("concurrent-worker-token");
      expect(await hRace.redis.get(`zenote:recovery:lock:zenote-processing-jobs:${TARGET_JOB_ID}`)).toBeNull();
    });

    it("aborts safely if BullMQ state changes after lock acquisition or if DB CAS detects concurrent change", async () => {
      const hStateFlip = createHarness();
      let checks = 0;
      vi.mocked(hStateFlip.queueJob!.getState).mockImplementation(async () => (++checks === 1 ? "active" : "waiting"));

      const flipRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: hStateFlip.db, redis: hStateFlip.redis, queue: hStateFlip.queue, runEmbedding: hStateFlip.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );
      expect(flipRes.ok).toBe(false);
      expect(flipRes.status).toBe("ABORTED");
      expect(hStateFlip.defaultRunEmbedding).not.toHaveBeenCalled();

      // DB CAS conflict
      const hCas = createHarness({ failUpdateCas: true });
      const casRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: hCas.db, redis: hCas.redis, queue: hCas.queue, runEmbedding: hCas.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );
      expect(casRes.ok).toBe(false);
      expect(casRes.status).toBe("ABORTED");
      expect(hCas.defaultRunEmbedding).not.toHaveBeenCalled();
      expect(hCas.state.moveToCompletedCalls).toHaveLength(0);
    });
  });

  describe("Queue & processing isolation boundaries", () => {
    it("never instantiates Worker, never calls global maintenance/dispatch/unrelated services, and fails closed on non-active queue states", async () => {
      for (const badState of ["waiting", "delayed", "prioritized", "completed", "failed", "waiting-children", null]) {
        const h = createHarness({ queueState: badState });
        const res = await executeIsolatedEmbeddingRecovery(
          { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
          { db: h.db, redis: h.redis, queue: h.queue, runEmbedding: h.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
        );
        expect(res.ok, `state=${badState}`).toBe(false);
        expect(res.status, `state=${badState}`).toBe("BLOCKED");
        expect(h.defaultRunEmbedding).not.toHaveBeenCalled();
      }

      // Execute full recovery cleanly and verify zero Worker / maintenance / side service invocations
      const hOk = createHarness({
        unrelatedActiveJobs: 2,
        queueCounts: { waiting: 3, active: 1, delayed: 1, prioritized: 0 },
      });
      const okRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: hOk.db, redis: hOk.redis, queue: hOk.queue, runEmbedding: hOk.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );

      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe("SUCCEEDED");
      expect(okRes.queueSettlement).toBe("completed");
      expect(hOk.state.moveToCompletedCalls).toHaveLength(1);
      expect(hOk.state.moveToCompletedCalls[0]!.fetchNext).toBe(false);
      expect(bullmqSpies.workerConstructed).not.toHaveBeenCalled();
      expect(maintenanceSpies.reconcileStrandedProcessingJobs).not.toHaveBeenCalled();
      expect(maintenanceSpies.retryPendingOrphanStorageCleanups).not.toHaveBeenCalled();
      expect(maintenanceSpies.dispatchProcessingJob).not.toHaveBeenCalled();
      expect(sideServiceSpies.getAIService).not.toHaveBeenCalled();
      expect(sideServiceSpies.getSpeechService).not.toHaveBeenCalled();
      expect(sideServiceSpies.runDocumentExtractionJob).not.toHaveBeenCalled();
      expect(sideServiceSpies.runTranscriptionJob).not.toHaveBeenCalled();
      expect(sideServiceSpies.runNoteGenerationJob).not.toHaveBeenCalled();
      expect(sideServiceSpies.runGoogleImportJob).not.toHaveBeenCalled();
    });
  });

  describe("Idempotency, false-success prevention & failure handling", () => {
    it("prevents false-success settlement if pipeline no-ops or omits embeddings, and settles FAILED/CANCELLED cleanly", async () => {
      // 1. Pipeline no-ops (DB remains QUEUED/RUNNING)
      const hNoop = createHarness();
      const noopRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: hNoop.db, redis: hNoop.redis, queue: hNoop.queue, runEmbedding: vi.fn(async () => undefined), env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );
      expect(noopRes.ok).toBe(false);
      expect(noopRes.status).toBe("FAILED");
      expect(noopRes.queueSettlement).toBe("skipped");
      expect(hNoop.state.moveToCompletedCalls).toHaveLength(0);
      expect(hNoop.state.job?.status).toBe("FAILED");

      // 2. DB says SUCCEEDED but 0 chunks or null vector written
      const hZeroChunks = createHarness();
      const zeroRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        {
          db: hZeroChunks.db,
          redis: hZeroChunks.redis,
          queue: hZeroChunks.queue,
          runEmbedding: vi.fn(async () => {
            hZeroChunks.state.job!.status = "SUCCEEDED";
            hZeroChunks.state.job!.completedAt = new Date(NOW_MS);
            hZeroChunks.state.materialChunks = [{ materialId: TARGET_MATERIAL_ID, content: "x", hasEmbedding: false }];
          }),
          env: VALID_AZURE_ENV,
          nowMs: () => NOW_MS,
        }
      );
      expect(zeroRes.ok).toBe(false);
      expect(zeroRes.error).toMatch(/chunk invariant failed/i);
      expect(hZeroChunks.state.moveToCompletedCalls).toHaveLength(0);

      // 3. Pipeline marks DB FAILED (scrubbed secret) -> moveToFailed(UnrecoverableError)
      const hFailed = createHarness();
      const failedRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        {
          db: hFailed.db,
          redis: hFailed.redis,
          queue: hFailed.queue,
          runEmbedding: vi.fn(async () => {
            hFailed.state.job!.status = "FAILED";
            hFailed.state.job!.completedAt = new Date(NOW_MS);
            hFailed.state.job!.error = "Azure failed api-key=super-secret-leak-999";
          }),
          env: VALID_AZURE_ENV,
          nowMs: () => NOW_MS,
        }
      );
      expect(failedRes.ok).toBe(false);
      expect(failedRes.status).toBe("FAILED");
      expect(failedRes.queueSettlement).toBe("failed");
      expect(failedRes.error).not.toContain("super-secret-leak-999");
      expect(hFailed.state.moveToFailedCalls).toHaveLength(1);
      expect(hFailed.state.moveToFailedCalls[0]!.err).toBeInstanceOf(UnrecoverableError);
      expect(hFailed.state.moveToFailedCalls[0]!.fetchNext).toBe(false);

      // 4. Existing partial chunks replaced cleanly without disturbing unrelated materials
      const hPartial = createHarness({
        materialChunks: [
          { materialId: TARGET_MATERIAL_ID, content: "stale partial", hasEmbedding: false },
          { materialId: "unrelated-mat-1", content: "keep me", hasEmbedding: true },
        ],
      });
      const partialRes = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: hPartial.db, redis: hPartial.redis, queue: hPartial.queue, runEmbedding: hPartial.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );
      expect(partialRes.ok).toBe(true);
      expect(hPartial.state.materialChunks.filter((c) => c.materialId === TARGET_MATERIAL_ID)).toHaveLength(1);
      expect(hPartial.state.materialChunks.filter((c) => c.materialId === "unrelated-mat-1")).toHaveLength(1);
    });

    it("reports DB SUCCEEDED truthfully while surfacing queueSettlement='settlement_error' if BullMQ moveToCompleted throws", async () => {
      const h = createHarness({ queueSettleError: new Error("Redis ETIMEDOUT during completion") });
      const res = await executeIsolatedEmbeddingRecovery(
        { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
        { db: h.db, redis: h.redis, queue: h.queue, runEmbedding: h.defaultRunEmbedding, env: VALID_AZURE_ENV, nowMs: () => NOW_MS }
      );
      expect(res.ok).toBe(true);
      expect(res.status).toBe("SUCCEEDED");
      expect(res.chunkCount).toBe(1);
      expect(res.queueSettlement).toBe("settlement_error");
      expect(res.warnings.some((w) => w.includes("BullMQ completion settlement failed"))).toBe(true);
    });
  });

  describe("Real runEmbeddingJob + mocked DB + mocked AzureOpenAI wiring", () => {
    it("executes single-row RUNNING -> QUEUED (attempts 0->1) -> SUCCEEDED and persists 1536-dim Azure vectors and UsageRecord", async () => {
      vi.resetModules();

      const rows: Array<{ materialId: string; hasEmbedding: boolean }> = [];
      let jobRow = makeTargetJob();
      const matRow = makeTargetMaterial();
      const usageWrites: Array<Record<string, unknown>> = [];

      const mockTx = {
        $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
          const sqlText = Array.isArray(strings) ? strings.join(" ") : "";
          if (sqlText.includes('INSERT INTO "MaterialChunk"')) {
            rows.push({ materialId: TARGET_MATERIAL_ID, hasEmbedding: true });
          }
          return 1;
        }),
        $queryRaw: vi.fn(async () => []),
        materialChunk: {
          deleteMany: vi.fn(async ({ where }: { where: { materialId: string } }) => {
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (rows[i]!.materialId === where.materialId) rows.splice(i, 1);
            }
            return { count: 0 };
          }),
        },
        material: {
          findUnique: vi.fn(async () => matRow),
        },
        processingJob: {
          updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<RecoveryDbJobRow> }) => {
            if (where.id !== jobRow.id || (where.status && jobRow.status !== where.status)) return { count: 0 };
            jobRow = { ...jobRow, ...data };
            return { count: 1 };
          }),
        },
      };

      const wiredDb = {
        $transaction: vi.fn(async (fn: (t: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
        $queryRaw: vi.fn(async (q: Prisma.Sql) => {
          void q;
          return [{ count: rows.filter((r) => r.materialId === TARGET_MATERIAL_ID && r.hasEmbedding).length }];
        }),
        processingJob: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === jobRow.id ? { ...jobRow } : null)),
          updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<RecoveryDbJobRow> }) => {
            if (where.id !== jobRow.id || (where.status && typeof where.status === "string" && jobRow.status !== where.status)) {
              return { count: 0 };
            }
            if (where.attempts !== undefined && jobRow.attempts !== where.attempts) return { count: 0 };
            jobRow = { ...jobRow, ...data };
            return { count: 1 };
          }),
          count: vi.fn(async () => 0),
        },
        material: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === matRow.id ? { ...matRow } : null)),
        },
        materialChunk: {
          count: vi.fn(async ({ where }: { where: { materialId: string } }) => rows.filter((r) => r.materialId === where.materialId).length),
        },
        transcript: { findUnique: vi.fn(async () => null) },
        usageRecord: {
          createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
            usageWrites.push(...data);
            return { count: data.length };
          }),
        },
      };

      azureCreateMock.mockResolvedValue({
        data: [{ index: 0, object: "embedding", embedding: Array.from({ length: 1536 }, () => 0.25) }],
        model: "text-embedding-3-small",
        object: "list",
        usage: { prompt_tokens: 9, total_tokens: 9 },
      });

      vi.doMock("@/lib/schema-compat", () => ({
        hasProcessingJobQueueColumns: vi.fn().mockResolvedValue(true),
        getSchemaCapabilityCachedOrDefault: vi.fn(() => true),
        PROCESSING_JOB_BASE_SELECT: { id: true },
      }));
      vi.doMock("@/lib/db", () => ({ db: wiredDb }));
      vi.doMock("openai", async () => {
        const actual = await vi.importActual<typeof import("openai")>("openai");
        return {
          ...actual,
          AzureOpenAI: class MockAzureOpenAI {
            embeddings = { create: azureCreateMock };
          },
        };
      });
      vi.doMock("@/lib/observability/datadog", () => ({ sendDatadogMetric: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/observability/azure-monitor", () => ({ sendAzureMonitorMetric: vi.fn().mockResolvedValue(undefined) }));

      const prevEnv = process.env;
      process.env = { ...prevEnv, ...VALID_AZURE_ENV };
      try {
        const { runEmbeddingJob } = await import("@/lib/ingestion");
        const { executeIsolatedEmbeddingRecovery: execIsolated } = await import("@/lib/queue/isolated-embedding-recovery");
        const redis = new InMemoryRedisMock(() => NOW_MS);
        const settled: Array<{ val: unknown; fetchNext?: boolean }> = [];
        const qJob: RecoveryQueueJobLike = {
          id: `EMBEDDING_${TARGET_JOB_ID}`,
          name: "EMBEDDING",
          data: { jobId: TARGET_JOB_ID, type: "EMBEDDING" },
          getState: vi.fn(async () => "active"),
          extendLock: vi.fn(async () => 1),
          moveToCompleted: vi.fn(async (val, _t, fetchNext) => {
            settled.push({ val, fetchNext });
          }),
          moveToFailed: vi.fn(),
        };
        const queue: RecoveryQueueLike = {
          name: "zenote-processing-jobs",
          opts: { prefix: "bull" },
          getJob: vi.fn(async () => qJob),
          getJobCounts: vi.fn(async () => ({ waiting: 0, active: 1, delayed: 0, prioritized: 0 })),
        };

        const res = await execIsolated(
          { jobId: TARGET_JOB_ID, execute: true, confirmJobId: TARGET_JOB_ID, confirmMaterialId: TARGET_MATERIAL_ID },
          {
            db: wiredDb as unknown as RecoveryDbClient,
            redis,
            queue,
            runEmbedding: runEmbeddingJob,
            env: VALID_AZURE_ENV,
            nowMs: () => NOW_MS,
          }
        );

        expect(res).toMatchObject({
          ok: true,
          status: "SUCCEEDED",
          error: null,
          blockers: [],
        });
        expect(res.chunkCount).toBe(1);
        expect(res.embeddedChunkCount).toBe(1);
        expect(jobRow.status).toBe("SUCCEEDED");
        expect(jobRow.attempts).toBe(1);
        expect(azureCreateMock).toHaveBeenCalledTimes(1);
        expect(usageWrites).toHaveLength(2);
        expect(usageWrites[0]).toMatchObject({ kind: "AI_REQUEST", quantity: 1 });
        expect(usageWrites[1]).toMatchObject({ kind: "AI_TOKENS_INPUT", quantity: 9 });
        expect(settled).toHaveLength(1);
        expect(settled[0]!.fetchNext).toBe(false);
      } finally {
        process.env = prevEnv;
        vi.resetModules();
      }
    });
  });

  describe("CLI entrypoint safety (preflight vs execute)", () => {
    it("runs --preflight cleanly without mutating DB/Redis/Azure or leaking secrets, and blocks missing execute confirmations", async () => {
      const { runRecoveryCli } = await import("../../../../scripts/recover-stranded-embedding-job");
      const h = createHarness();
      const out: string[] = [];
      const err: string[] = [];

      const code = await runRecoveryCli([`--job-id=${TARGET_JOB_ID}`, "--preflight", "--json"], {
        loadEnv: () => undefined,
        createDeps: async () => ({
          deps: { db: h.db, redis: h.redis, queue: h.queue, env: VALID_AZURE_ENV, nowMs: () => NOW_MS },
          cleanup: async () => undefined,
        }),
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });

      expect(code).toBe(0);
      expect(err).toHaveLength(0);
      const parsed = JSON.parse(out.join("\n"));
      expect(parsed.ready).toBe(true);
      expect(out.join("\n")).not.toContain(VALID_AZURE_ENV.AZURE_OPENAI_API_KEY);
      expect(out.join("\n")).not.toContain(VALID_AZURE_ENV.AZURE_OPENAI_ENDPOINT);
      expect(h.db.processingJob.updateMany).not.toHaveBeenCalled();

      const badExecOut: string[] = [];
      const badExecErr: string[] = [];
      const badCode = await runRecoveryCli([`--job-id=${TARGET_JOB_ID}`, "--execute"], {
        stdout: (l) => badExecOut.push(l),
        stderr: (l) => badExecErr.push(l),
      });
      expect(badCode).toBe(1);
      expect(badExecErr.join("\n")).toContain("ERR_MISSING_CONFIRMATION");
    });
  });
});
