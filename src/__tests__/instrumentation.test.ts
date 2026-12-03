import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const kvMocks = vi.hoisted(() => ({
  hydrateEnvFromAzureKeyVault: vi.fn().mockResolvedValue({
    attempted: false,
    loadedKeys: [],
    skippedKeys: [],
  }),
}));
vi.mock("@/lib/cloud/key-vault", () => kvMocks);

const dbMocks = vi.hoisted(() => ({
  checkDatabaseConnectivity: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    checkDatabaseConnectivity: dbMocks.checkDatabaseConnectivity,
  };
});

const docExtraction = vi.hoisted(() => ({
  recoverPersistedDocumentExtractionJobs: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/lib/document-extraction", () => docExtraction);

const queueWorkerMocks = vi.hoisted(() => ({
  startProcessingWorker: vi.fn().mockResolvedValue(null),
  startMaintenanceSchedulers: vi.fn(),
  runStartupReconciliationPass: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/queue/worker", () => queueWorkerMocks);

describe("Instrumentation startup hook (Phase 11.3.3D.1 & Stage A)", () => {
  const originalEnv = process.env;
  let lifecycleEvents: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    lifecycleEvents = [];
    kvMocks.hydrateEnvFromAzureKeyVault.mockResolvedValue({
      attempted: false,
      loadedKeys: [],
      skippedKeys: [],
    });
    dbMocks.checkDatabaseConnectivity.mockImplementation(async () => {
      lifecycleEvents.push("db_ping");
      return true;
    });
    queueWorkerMocks.startProcessingWorker.mockImplementation(async () => {
      lifecycleEvents.push("start_processing_worker");
      return null;
    });
    queueWorkerMocks.startMaintenanceSchedulers.mockImplementation(() => {
      lifecycleEvents.push("start_maintenance_schedulers");
    });
    queueWorkerMocks.runStartupReconciliationPass.mockImplementation(async () => {
      lifecycleEvents.push("run_startup_reconciliation");
    });
    docExtraction.recoverPersistedDocumentExtractionJobs.mockImplementation(async () => {
      lifecycleEvents.push("recover_extraction_jobs");
      return 0;
    });
    process.env = { ...originalEnv };
    delete process.env.BULLMQ_DEDICATED_WORKER;
    delete process.env.BULLMQ_EMBEDDED_WORKER;
    delete process.env.BULLMQ_EMBEDDED_MAINTENANCE;
    delete process.env.FAIL_ON_INVALID_CONFIG;
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
  });

  it("initiates canonical async sequential startup recovery and preserves exact step ordering", async () => {
    vi.useFakeTimers();
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";

    const startupRecovery = await import("@/lib/queue/startup-recovery");
    const recoverySpy = vi.spyOn(startupRecovery, "runSequentialStartupRecovery");

    const { register } = await import("@/instrumentation");
    await register();

    // Embedded worker boots immediately with maintenance deferred until async recovery runs.
    expect(queueWorkerMocks.startProcessingWorker).toHaveBeenCalledTimes(1);
    expect(queueWorkerMocks.startProcessingWorker).toHaveBeenCalledWith({
      enableScheduledMaintenance: false,
    });
    expect(recoverySpy).toHaveBeenCalledTimes(1);
    expect(recoverySpy).toHaveBeenCalledWith({
      runExtractionRecovery: true,
      runMaintenance: true,
    });
    expect(queueWorkerMocks.startMaintenanceSchedulers).not.toHaveBeenCalled();
    expect(docExtraction.recoverPersistedDocumentExtractionJobs).not.toHaveBeenCalled();

    // Deterministically elapse the 750ms startup settle delay and flush async recovery.
    await vi.advanceTimersByTimeAsync(750);

    expect(dbMocks.checkDatabaseConnectivity).toHaveBeenCalledWith(3_000);
    expect(queueWorkerMocks.startMaintenanceSchedulers).toHaveBeenCalledTimes(1);
    expect(queueWorkerMocks.startMaintenanceSchedulers).toHaveBeenCalledWith({
      runImmediateReconciliation: false,
    });
    expect(queueWorkerMocks.runStartupReconciliationPass).toHaveBeenCalledTimes(1);
    expect(queueWorkerMocks.runStartupReconciliationPass).toHaveBeenCalledWith("startup");
    expect(docExtraction.recoverPersistedDocumentExtractionJobs).toHaveBeenCalledTimes(1);
    expect(docExtraction.recoverPersistedDocumentExtractionJobs).toHaveBeenCalledWith(10, {
      source: "independent",
    });
    expect(lifecycleEvents).toEqual([
      "start_processing_worker",
      "db_ping",
      "start_maintenance_schedulers",
      "run_startup_reconciliation",
      "recover_extraction_jobs",
    ]);

    recoverySpy.mockRestore();
  });

  it("contains startup DB unavailability during async recovery without firing parallel reconciliation", async () => {
    vi.useFakeTimers();
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    dbMocks.checkDatabaseConnectivity.mockImplementationOnce(async () => {
      lifecycleEvents.push("db_ping_failed");
      return false;
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { register } = await import("@/instrumentation");
    await register();
    await vi.advanceTimersByTimeAsync(750);

    expect(queueWorkerMocks.startMaintenanceSchedulers).toHaveBeenCalledTimes(1);
    expect(queueWorkerMocks.runStartupReconciliationPass).not.toHaveBeenCalled();
    expect(docExtraction.recoverPersistedDocumentExtractionJobs).toHaveBeenCalledTimes(1);
    expect(lifecycleEvents).toEqual([
      "start_processing_worker",
      "db_ping_failed",
      "start_maintenance_schedulers",
      "recover_extraction_jobs",
    ]);
    expect(JSON.stringify(warnSpy.mock.calls)).toContain("startup_db_unavailable_deferred");

    warnSpy.mockRestore();
  });

  it("skips embedded worker, maintenance schedulers, and startup recovery when BULLMQ_DEDICATED_WORKER=true", async () => {
    vi.useFakeTimers();
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.BULLMQ_DEDICATED_WORKER = "true";

    const { register } = await import("@/instrumentation");
    await register();
    await vi.advanceTimersByTimeAsync(750);

    expect(docExtraction.recoverPersistedDocumentExtractionJobs).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startProcessingWorker).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startMaintenanceSchedulers).not.toHaveBeenCalled();
    expect(queueWorkerMocks.runStartupReconciliationPass).not.toHaveBeenCalled();
  });

  it("skips embedded worker and maintenance when BULLMQ_EMBEDDED_WORKER=false", async () => {
    vi.useFakeTimers();
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.BULLMQ_EMBEDDED_WORKER = "false";

    const { register } = await import("@/instrumentation");
    await register();
    await vi.advanceTimersByTimeAsync(750);

    expect(docExtraction.recoverPersistedDocumentExtractionJobs).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startProcessingWorker).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startMaintenanceSchedulers).not.toHaveBeenCalled();
    expect(queueWorkerMocks.runStartupReconciliationPass).not.toHaveBeenCalled();
  });

  it("does not invoke recovery during production build phase", async () => {
    vi.useFakeTimers();
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-build";

    const { register } = await import("@/instrumentation");
    await register();
    await vi.advanceTimersByTimeAsync(750);

    expect(docExtraction.recoverPersistedDocumentExtractionJobs).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startProcessingWorker).not.toHaveBeenCalled();
  });

  it("does not invoke recovery in non-nodejs (e.g. edge) runtimes", async () => {
    vi.useFakeTimers();
    process.env.NEXT_RUNTIME = "edge";
    process.env.NEXT_PHASE = "phase-production-server";

    const { register } = await import("@/instrumentation");
    await register();
    await vi.advanceTimersByTimeAsync(750);

    expect(docExtraction.recoverPersistedDocumentExtractionJobs).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startProcessingWorker).not.toHaveBeenCalled();
  });

  it("aborts startup recovery and worker registration when Key Vault hydration fails (AUD-03, NEW-04)", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    kvMocks.hydrateEnvFromAzureKeyVault.mockRejectedValueOnce(new Error("Vault unreachable"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { register } = await import("@/instrumentation");
    await register();

    expect(docExtraction.recoverPersistedDocumentExtractionJobs).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startProcessingWorker).not.toHaveBeenCalled();
    expect(queueWorkerMocks.startMaintenanceSchedulers).not.toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).toContain("key_vault_hydration_failed");

    process.env.FAIL_ON_INVALID_CONFIG = "true";
    kvMocks.hydrateEnvFromAzureKeyVault.mockRejectedValueOnce(new Error("Vault strict error"));
    await expect(register()).rejects.toThrow("Vault strict error");
    errorSpy.mockRestore();
  });

  it("emits runtime_config_validation_failed alert token when strict config validation fails (NEW-04)", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.CLOUD_PRODUCTION_STRICT = "true";
    process.env.BULLMQ_DEDICATED_WORKER = "true";
    process.env.BULLMQ_EMBEDDED_WORKER = "false";
    delete process.env.DATABASE_URL;
    delete process.env.NEXTAUTH_SECRET;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { register } = await import("@/instrumentation");
    await register();

    expect(JSON.stringify(errorSpy.mock.calls)).toContain("runtime_config_validation_failed");

    process.env.FAIL_ON_INVALID_CONFIG = "true";
    await expect(register()).rejects.toThrow(/validation failed/i);
    errorSpy.mockRestore();
  });
});
