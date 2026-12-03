import { checkDatabaseConnectivity } from "@/lib/db";
import { recoverPersistedDocumentExtractionJobs } from "@/lib/document-extraction";
import { createPhaseTimer } from "@/lib/observability/perf";
import { logRuntimeEvent } from "@/lib/queue/logger";
import { runStartupReconciliationPass, startMaintenanceSchedulers } from "@/lib/queue/worker";

/**
 * Serializes startup maintenance schedulers, stranded-job reconciliation, and
 * persisted extraction recovery behind a brief settle delay and single DB ping
 * so server boot avoids concurrent cold-connection bursts.
 */
export async function runSequentialStartupRecovery(options: {
  runExtractionRecovery: boolean;
  runMaintenance: boolean;
  settleDelayMs?: number;
  dbTimeoutMs?: number;
}): Promise<{ dbReachable: boolean; ranReconciliation: boolean; ranExtractionRecovery: boolean }> {
  const perf = createPhaseTimer("web.startup_recovery", { service: "zenote-web" });

  const settleDelayMs = options.settleDelayMs ?? 750;
  if (settleDelayMs > 0) {
    await perf.measure(
      "settle_delay",
      () =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, settleDelayMs);
          timer.unref?.();
        })
    );
  }

  const dbReachable = await perf.measure("db_ping", () =>
    checkDatabaseConnectivity(options.dbTimeoutMs ?? 3_000)
  );

  if (options.runMaintenance) {
    try {
      startMaintenanceSchedulers({ runImmediateReconciliation: false });
    } catch (err) {
      console.error("[instrumentation] error registering maintenance schedulers", err);
    }
  }

  if (!dbReachable) {
    logRuntimeEvent("warn", {
      service: "zenote-web",
      event: "startup_db_unavailable_deferred",
    });
    if (options.runExtractionRecovery) {
      try {
        await perf.measure("extraction_recovery_deferred", () =>
          recoverPersistedDocumentExtractionJobs(10, { source: "independent" })
        );
      } catch (err) {
        console.error("[instrumentation] error scheduling deferred extraction recovery", err);
      }
    }
    perf.emit({ dbReachable: false });
    return {
      dbReachable: false,
      ranReconciliation: false,
      ranExtractionRecovery: options.runExtractionRecovery,
    };
  }

  let ranReconciliation = false;
  if (options.runMaintenance) {
    try {
      await perf.measure("reconciliation", () => runStartupReconciliationPass("startup"));
      ranReconciliation = true;
    } catch (err) {
      logRuntimeEvent(
        "error",
        {
          service: "zenote-web",
          event: "reconciliation_startup_failed",
        },
        err
      );
    }
  }

  let ranExtractionRecovery = false;
  if (options.runExtractionRecovery) {
    try {
      await perf.measure("extraction_recovery", () =>
        recoverPersistedDocumentExtractionJobs(10, { source: "independent" })
      );
      ranExtractionRecovery = true;
    } catch (err) {
      console.error("[instrumentation] error recovering persisted extraction jobs", err);
    }
  }

  perf.emit({ dbReachable: true, ranReconciliation, ranExtractionRecovery });
  return { dbReachable: true, ranReconciliation, ranExtractionRecovery };
}
