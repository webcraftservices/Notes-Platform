import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Simulates real PostgreSQL 25P02 transaction abort semantics and Phase-11 schema drift
 * (migrations 1–11 applied; migrations 12–14 unapplied: missing Note.externalRef,
 * ProcessingJob.{attempts,maxAttempts,workerId,queueJobId,updatedAt},
 * ConnectedAccount.{watchChannelId,...}, Subscription.{externalSubscriptionId,...},
 * OrphanStorageCleanup, and BillingWebhookEvent).
 */
function makePgError(code: string, message: string) {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

const pgSim = vi.hoisted(() => {
  const state = {
    migratedPhase14Plus: false,
    jobs: [] as Array<Record<string, unknown>>,
    notes: [] as Array<Record<string, unknown>>,
    connectedAccounts: [] as Array<Record<string, unknown>>,
  };

  function assertSelectColumns(
    select: Record<string, unknown> | undefined,
    forbiddenWhenUnmigrated: string[],
    model: string,
    txState?: { aborted: boolean }
  ) {
    if (txState?.aborted) {
      throw makePgError("25P02", "current transaction is aborted, commands ignored until end of transaction block");
    }
    if (state.migratedPhase14Plus) return;
    if (!select) {
      txState && (txState.aborted = true);
      throw makePgError("42703", `column ${model}.${forbiddenWhenUnmigrated[0]} does not exist`);
    }
    for (const col of forbiddenWhenUnmigrated) {
      if (col in select && select[col] !== false && select[col] !== undefined) {
        txState && (txState.aborted = true);
        throw makePgError("42703", `column ${model}.${col} does not exist`);
      }
    }
  }

  function infoSchemaHandler(sql: string) {
    if (!sql.includes("information_schema")) return null;
    const val = state.migratedPhase14Plus;
    return [
      {
        noteExternalRef: val,
        processingJobAttempts: val,
        processingJobUpdatedAt: val,
        connectedAccountWatch: val,
        subscriptionBilling: val,
        orphanStorageCleanupTable: val,
        billingWebhookEventTable: val,
      },
    ];
  }

  function makeClient(txState?: { aborted: boolean }) {
    const checkAborted = () => {
      if (txState?.aborted) {
        throw makePgError("25P02", "current transaction is aborted, commands ignored until end of transaction block");
      }
    };

    return {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        checkAborted();
        const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
        const probe = infoSchemaHandler(sql);
        if (probe) return probe;

        if (sql.includes('INSERT INTO "ProcessingJob"')) {
          const [id, userId, materialId, type] = values as [string, string, string | null, string];
          const job = {
            id,
            userId,
            materialId,
            type,
            status: "QUEUED",
            progress: 0,
            error: null,
            metadata: null,
            createdAt: new Date(),
            startedAt: null,
            completedAt: null,
          };
          state.jobs.push(job);
          return [job];
        }
        return [];
      }),
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        checkAborted();
        const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
        if (sql.includes('UPDATE "ProcessingJob"') && sql.includes("SET \"status\" = 'RUNNING'")) {
          const [startedAt, jobId] = values as [Date, string];
          const j = state.jobs.find((row) => row.id === jobId && row.status === "QUEUED");
          if (!j) return 0;
          j.status = "RUNNING";
          j.startedAt = startedAt;
          return 1;
        }
        if (sql.includes('UPDATE "ProcessingJob"') && sql.includes("SET \"status\" = 'SUCCEEDED'")) {
          const [completedAt, jobId] = values as [Date, string];
          const j = state.jobs.find((row) => row.id === jobId && row.status === "RUNNING");
          if (!j) return 0;
          j.status = "SUCCEEDED";
          j.progress = 100;
          j.completedAt = completedAt;
          return 1;
        }
        if (sql.includes('UPDATE "ProcessingJob"') && sql.includes("SET \"status\" = 'FAILED'")) {
          if (values.length === 3) {
            const [errorMsg, completedAt, jobId] = values as [string, Date, string];
            const target = state.jobs.find(
              (r) => r.id === jobId && (r.status === "QUEUED" || r.status === "RUNNING")
            );
            if (target) {
              target.status = "FAILED";
              target.error = errorMsg;
              target.completedAt = completedAt;
              return 1;
            }
          }
          return 0;
        }
        return 0;
      }),
      topic: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          checkAborted();
          return { id: where.id, name: "Thermodynamics", deletedAt: null, chapter: { deletedAt: null, subject: { deletedAt: null, groupId: null } } };
        }),
      },
      material: {
        findUnique: vi.fn(async () => {
          checkAborted();
          return {
            id: "mat-1",
            ownerId: "user-1",
            deletedAt: null,
            groupId: null,
            group: null,
            subject: null,
            chapter: null,
            topic: null,
          };
        }),
      },
      note: {
        findFirst: vi.fn(async (args: { where: { topicId?: string }; select?: Record<string, unknown> }) => {
          assertSelectColumns(args?.select, ["externalRef"], "Note", txState);
          return state.notes.find((n) => n.topicId === args.where.topicId) ?? null;
        }),
        findUnique: vi.fn(async (args: { where: { id?: string }; select?: Record<string, unknown> }) => {
          assertSelectColumns(args?.select, ["externalRef"], "Note", txState);
          return state.notes.find((n) => n.id === args.where.id) ?? null;
        }),
        create: vi.fn(async (args: { data: Record<string, unknown>; select?: Record<string, unknown> }) => {
          assertSelectColumns(args?.select, ["externalRef"], "Note", txState);
          const created = {
            id: `note-${state.notes.length + 1}`,
            ...args.data,
            templateKind: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
            blocks: [],
          };
          state.notes.push(created);
          return created;
        }),
      },
      processingJob: {
        findFirst: vi.fn(async (args: { where: Record<string, unknown>; select?: Record<string, unknown> }) => {
          assertSelectColumns(
            args?.select,
            ["attempts", "maxAttempts", "workerId", "queueJobId", "updatedAt"],
            "ProcessingJob",
            txState
          );
          return state.jobs.find((j) => j.materialId === args.where.materialId && j.status === "QUEUED") ?? null;
        }),
        findUnique: vi.fn(async (args: { where: { id: string }; select?: Record<string, unknown> }) => {
          assertSelectColumns(
            args?.select,
            ["attempts", "maxAttempts", "workerId", "queueJobId", "updatedAt"],
            "ProcessingJob",
            txState
          );
          return state.jobs.find((j) => j.id === args.where.id) ?? null;
        }),
        create: vi.fn(async (args: { data: Record<string, unknown>; select?: Record<string, unknown> }) => {
          if (!state.migratedPhase14Plus) {
            txState && (txState.aborted = true);
            throw makePgError("42703", "column ProcessingJob.updatedAt does not exist");
          }
          const created = { id: `job-${state.jobs.length + 1}`, ...args.data, createdAt: new Date(), updatedAt: new Date() };
          state.jobs.push(created);
          return created;
        }),
        updateMany: vi.fn(async () => {
          if (!state.migratedPhase14Plus) {
            txState && (txState.aborted = true);
            throw makePgError("42703", "column ProcessingJob.updatedAt does not exist");
          }
          return { count: 1 };
        }),
      },
      connectedAccount: {
        findFirst: vi.fn(async (args: { select?: Record<string, unknown> }) => {
          assertSelectColumns(
            args?.select,
            ["watchChannelId", "watchResourceId", "syncStatus", "changesPageToken"],
            "ConnectedAccount",
            txState
          );
          return state.connectedAccounts[0] ?? null;
        }),
        upsert: vi.fn(async (args: { create: Record<string, unknown>; select?: Record<string, unknown> }) => {
          assertSelectColumns(
            args?.select,
            ["watchChannelId", "syncStatus"],
            "ConnectedAccount",
            txState
          );
          if (!state.migratedPhase14Plus && ("syncStatus" in args.create || "watchChannelId" in args.create)) {
            throw makePgError("42703", "column ConnectedAccount.syncStatus does not exist");
          }
          const row = { id: "acc-1", ...args.create, connectedAt: new Date(), lastSyncedAt: null, revokedAt: null };
          state.connectedAccounts = [row];
          return row;
        }),
        update: vi.fn(async (args: { data: Record<string, unknown>; select?: Record<string, unknown> }) => {
          assertSelectColumns(args?.select, ["watchChannelId", "syncStatus"], "ConnectedAccount", txState);
          if (!state.migratedPhase14Plus && ("syncStatus" in args.data || "watchChannelId" in args.data)) {
            throw makePgError("42703", "column ConnectedAccount.watchChannelId does not exist");
          }
          return state.connectedAccounts[0] ?? {};
        }),
      },
      orphanStorageCleanup: {
        upsert: vi.fn(async () => {
          if (!state.migratedPhase14Plus) {
            throw makePgError("P2021", "The table `public.OrphanStorageCleanup` does not exist in the current database.");
          }
          return {};
        }),
        findMany: vi.fn(async () => {
          if (!state.migratedPhase14Plus) {
            throw makePgError("P2021", "The table `public.OrphanStorageCleanup` does not exist in the current database.");
          }
          return [];
        }),
      },
    };
  }

  const root = makeClient();
  return {
    state,
    db: {
      ...root,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const txState = { aborted: false };
        return fn(makeClient(txState));
      }),
    },
  };
});

vi.mock("@/lib/db", () => ({ db: pgSim.db }));
vi.mock("@/lib/search/note-embedding", () => ({
  syncNoteSearchIndex: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/crypto", () => ({
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string) => v.replace(/^enc:/, ""),
}));
vi.mock("@/lib/services/google-oauth", () => ({
  refreshGoogleAccessToken: vi.fn().mockResolvedValue({ access_token: "new-tok", expires_in: 3600 }),
  revokeGoogleToken: vi.fn().mockResolvedValue(undefined),
  GOOGLE_DRIVE_SCOPES: ["drive.readonly"],
}));
vi.mock("@/lib/services/google-drive", () => ({
  getGoogleDriveService: () => ({ stopWatchChannel: vi.fn() }),
}));
vi.mock("@/lib/observability/datadog", () => ({
  sendDatadogMetric: vi.fn().mockResolvedValue(undefined),
  sendDatadogLog: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/observability/azure-monitor", () => ({
  sendAzureMonitorMetric: vi.fn().mockResolvedValue(undefined),
  sendAzureMonitorLog: vi.fn().mockResolvedValue(undefined),
  sanitizeTelemetryProperties: (props: Record<string, unknown>) => props,
}));
vi.mock("@/lib/services/storage", () => ({
  getStorageService: () => ({
    deleteObject: vi.fn().mockRejectedValue(new Error("R2 down")),
  }),
}));

import {
  computeUnsupportedCapabilityTtlMs,
  isMissingSchemaColumnError,
  isMissingSchemaTableError,
  isTransactionAbortedError,
  isTransientDatabaseError,
  markSchemaCapability,
  probeSchemaCapabilities,
  refreshSchemaCapabilities,
  getCachedSchemaCapability,
  resetSchemaCapabilitiesForTesting,
  SUPPORTED_CAPABILITY_TTL_MS,
  UNSUPPORTED_CAPABILITY_INITIAL_TTL_MS,
  UNSUPPORTED_CAPABILITY_MAX_TTL_MS,
} from "@/lib/schema-compat";
import { getOrCreateTopicNote } from "@/lib/notes";
import { getAccessibleNote, getAccessibleProcessingJob } from "@/lib/access";
import { claimJob, completeJobWithin, createJobIfNoneActive, failJob } from "@/lib/processing-jobs";
import { disconnectGoogleAccount, getGoogleConnectionStatus, saveGoogleConnection } from "@/lib/google-connection";
import { deleteStorageObjectSafely, _resetPendingOrphanStorageCleanupsForTesting, getPendingOrphanStorageCleanups } from "@/lib/services/storage-cleanup";

describe("Schema-compat & Phase-11 Neon schema drift (zero 25P02 guarantee)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSchemaCapabilitiesForTesting();
    _resetPendingOrphanStorageCleanupsForTesting();
    pgSim.state.migratedPhase14Plus = false;
    pgSim.state.jobs = [];
    pgSim.state.notes = [];
    pgSim.state.connectedAccounts = [];
  });

  it("strictly classifies 42703/P2022 and 42P01/P2021 separately from 25P02 and transient DB outages", () => {
    expect(isMissingSchemaColumnError(makePgError("42703", 'column "externalRef" does not exist'), "externalRef")).toBe(true);
    expect(isMissingSchemaColumnError(makePgError("42703", 'column "otherCol" does not exist'), "externalRef")).toBe(false);
    expect(isMissingSchemaColumnError(makePgError("25P02", "current transaction is aborted, commands ignored until end of transaction block"))).toBe(false);
    expect(isMissingSchemaColumnError(makePgError("ECONNREFUSED", "connect ECONNREFUSED"))).toBe(false);

    expect(isMissingSchemaTableError(makePgError("P2021", "The table `public.OrphanStorageCleanup` does not exist"), "OrphanStorageCleanup")).toBe(true);
    expect(isMissingSchemaTableError(makePgError("42P01", 'relation "public.OrphanStorageCleanup" does not exist'), "OrphanStorageCleanup")).toBe(true);
    expect(isMissingSchemaTableError(makePgError("ECONNREFUSED", "connect ECONNREFUSED"), "OrphanStorageCleanup")).toBe(false);

    expect(isTransactionAbortedError(makePgError("25P02", "current transaction is aborted"))).toBe(true);
    expect(isTransientDatabaseError(makePgError("P1001", "Can't reach database server"))).toBe(true);
  });

  it("creates and reads Notes on a Phase-11 schema without triggering 42703 or 25P02", async () => {
    const created = await getOrCreateTopicNote({ id: "topic-p11", name: "Thermodynamics" }, "user-1");
    expect(created.id).toBe("note-1");

    const fetched = await getOrCreateTopicNote({ id: "topic-p11", name: "Thermodynamics" }, "user-1");
    expect(fetched.id).toBe("note-1");

    const accessible = await getAccessibleNote("note-1", "user-1");
    expect(accessible?.id).toBe("note-1");
  });

  it("creates, reads, claims, completes, and fails ProcessingJobs on a Phase-11 schema (missing attempts & updatedAt)", async () => {
    const { job, created } = await createJobIfNoneActive({
      userId: "user-1",
      materialId: "mat-1",
      type: "TRANSCRIPTION",
    });
    expect(created).toBe(true);
    expect(job?.id).toBeTruthy();

    const accessibleJob = await getAccessibleProcessingJob(job!.id, "user-1");
    expect(accessibleJob?.status).toBe("QUEUED");

    expect(await claimJob(job!.id)).toBe(true);
    await expect(
      pgSim.db.$transaction((tx: unknown) => completeJobWithin(tx, job!.id, "mat-1"))
    ).resolves.toBe(true);

    const { job: job2 } = await createJobIfNoneActive({
      userId: "user-1",
      materialId: "mat-1",
      type: "EMBEDDING",
    });
    await failJob(job2!.id, "EMBEDDING", new Error("Embedding key invalid"), "Failed");
    expect(pgSim.state.jobs.find((j) => j.id === job2!.id)?.status).toBe("FAILED");
  });

  it("saves, inspects, and disconnects Google ConnectedAccount cleanly without Phase 14 watch columns", async () => {
    await saveGoogleConnection({
      userId: "user-1",
      email: "student@example.edu",
      accessToken: "acc-tok",
      refreshToken: "ref-tok",
      expiresInSeconds: 3600,
    });

    const status = await getGoogleConnectionStatus("user-1");
    expect(status).toMatchObject({
      connected: true,
      email: "student@example.edu",
      syncStatus: "IDLE",
      watchActive: false,
    });

    await expect(disconnectGoogleAccount("user-1")).resolves.toBeUndefined();
  });

  it("handles missing OrphanStorageCleanup table cleanly via bounded in-memory tracking without spurious DB outage failures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const outcome = await deleteStorageObjectSafely("materials/user-1/orphaned.pdf", {
      route: "/api/materials/[materialId]/DELETE",
      op: "delete-material-object",
      materialId: "mat-1",
      userId: "user-1",
    });

    expect(outcome.deleted).toBe(false);
    expect(outcome.reconciliationRecorded).toBe(true);
    expect(getPendingOrphanStorageCleanups()).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it("backs off unsupported schema capability probes exponentially up to 10m and refreshes once migration lands", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-27T09:00:00.000Z"));
      expect(computeUnsupportedCapabilityTtlMs(1)).toBe(UNSUPPORTED_CAPABILITY_INITIAL_TTL_MS);
      expect(computeUnsupportedCapabilityTtlMs(2)).toBe(120_000);
      expect(computeUnsupportedCapabilityTtlMs(5)).toBe(UNSUPPORTED_CAPABILITY_MAX_TTL_MS);

      // 1st probe sees unmigrated schema -> 60s TTL
      await probeSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(1);
      expect(getCachedSchemaCapability("orphanStorageCleanupTable")).toBe(false);

      // Within 60s: stays cached (no DB probe)
      vi.advanceTimersByTime(59_000);
      await probeSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(1);

      // After 60s: 2nd probe runs and caches unsupported for 120s
      vi.advanceTimersByTime(2_000);
      await probeSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(2);

      // At +90s after 2nd probe (< 120s backoff): still cached!
      vi.advanceTimersByTime(90_000);
      await probeSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(2);

      // Simulate migration applying and expiring the 120s backoff window
      pgSim.state.migratedPhase14Plus = true;
      vi.advanceTimersByTime(31_000);
      const refreshed = await probeSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(3);
      expect(refreshed?.orphanStorageCleanupTable).toBe(true);
      expect(refreshed?.noteExternalRef).toBe(true);

      // Supported capabilities stay cached for 15 minutes
      vi.advanceTimersByTime(SUPPORTED_CAPABILITY_TTL_MS - 60_000);
      await probeSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(3);

      // Explicit refresh bypasses cache cleanly
      await refreshSchemaCapabilities();
      expect(pgSim.db.$queryRaw).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
