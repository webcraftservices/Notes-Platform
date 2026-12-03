import { loadEnvConfig } from "@next/env";
import { Queue } from "bullmq";
import { createBullMqRedisConnection, resolveBullMqRedisConfig } from "./connection";
import { getProcessingQueueName, type QueuedProcessingJobPayload } from "./dispatcher";
import {
  executeIsolatedEmbeddingRecovery,
  inspectStrandedEmbeddingRecoveryPreflight,
  IsolatedRecoveryError,
  parseRecoveryCliArgs,
  scrubRecoveryMessage,
  STRANDED_EMBEDDING_RECOVERY_ALLOWLIST,
  validateRecoveryTargetAllowlist,
  type RecoveryDependencies,
} from "./isolated-embedding-recovery";

export interface CliRuntimeHooks {
  loadEnv?: () => void;
  createDeps?: () => Promise<{ deps: RecoveryDependencies; cleanup: () => Promise<void> }>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/**
 * Runs the allowlisted single-job stranded embedding recovery CLI flow
 * (`--preflight` or explicit `--execute`) using injectable runtime hooks.
 */
export async function runRecoveryCli(argv: string[], hooks: CliRuntimeHooks = {}): Promise<number> {
  const stdout = hooks.stdout ?? ((line: string) => console.log(line));
  const stderr = hooks.stderr ?? ((line: string) => console.error(line));

  let parsed;
  try {
    parsed = parseRecoveryCliArgs(argv);
    validateRecoveryTargetAllowlist(
      parsed.jobId,
      STRANDED_EMBEDDING_RECOVERY_ALLOWLIST,
      parsed.confirmMaterialId
    );
  } catch (err) {
    const safeErr =
      err instanceof IsolatedRecoveryError
        ? { ok: false, code: err.code, error: err.message }
        : {
            ok: false,
            code: "ERR_INVALID_ARGS",
            error: scrubRecoveryMessage(err instanceof Error ? err.message : String(err)),
          };
    stderr(JSON.stringify(safeErr, null, 2));
    return 1;
  }

  if (hooks.loadEnv) {
    hooks.loadEnv();
  } else {
    if (process.env.NODE_ENV === "test") {
      Reflect.deleteProperty(process.env, "NODE_ENV");
    }
    loadEnvConfig(process.cwd(), false, { info() {}, error() {} });
  }

  let cleanup: (() => Promise<void>) | null = null;
  try {
    let deps: RecoveryDependencies;
    if (hooks.createDeps) {
      const built = await hooks.createDeps();
      deps = built.deps;
      cleanup = built.cleanup;
    } else {
      const redisCfg = resolveBullMqRedisConfig();
      if (!redisCfg) {
        throw new IsolatedRecoveryError(
          "ERR_REDIS_UNCONFIGURED",
          "BullMQ Redis configuration is missing; refusing unguarded recovery."
        );
      }
      const { db } = await import("@/lib/db");
      const queueName = getProcessingQueueName();
      const redisConn = createBullMqRedisConnection({ lazyConnect: false, maxRetriesPerRequest: null }, process.env, {
        maxReconnectAttempts: 1,
      });
      redisConn.on("error", () => {});
      const queue = new Queue<QueuedProcessingJobPayload>(queueName, { connection: redisConn });

      cleanup = async () => {
        await queue.close().catch(() => {});
        await redisConn.quit().catch(() => redisConn.disconnect());
        await db.$disconnect().catch(() => {});
      };

      deps = {
        db: db as unknown as RecoveryDependencies["db"],
        redis: redisConn as unknown as RecoveryDependencies["redis"],
        queue: queue as unknown as RecoveryDependencies["queue"],
        env: process.env,
      };
    }

    if (parsed.mode === "preflight") {
      const report = await inspectStrandedEmbeddingRecoveryPreflight({ jobId: parsed.jobId }, deps);
      if (parsed.json) {
        stdout(scrubRecoveryMessage(JSON.stringify(report, null, 2)));
      } else {
        stdout("=== Zenote Isolated Embedding Recovery — PREFLIGHT / DRY-RUN (Read-Only, Zero Mutations) ===");
        stdout(`Target Job ID       : ${report.target.jobId} (Queue: ${report.target.queueName}/${report.target.queueJobId})`);
        stdout(`Target Material ID  : ${report.target.materialId}`);
        stdout(
          `Azure Config Valid  : ${report.provider.valid} (provider=${report.provider.embeddingProvider ?? "unset"}, model=${report.provider.embeddingModel ?? "unset"}, dims=${report.provider.dimensions})`
        );
        stdout(
          `DB ProcessingJob    : status=${report.job.status ?? "missing"}, type=${report.job.type ?? "unknown"}, attempts=${report.job.attempts ?? "?"}/${report.job.maxAttempts ?? "?"}, stale=${report.job.isStaleRunning}`
        );
        stdout(
          `DB Material         : type=${report.material.type ?? "missing"}, status=${report.material.status ?? "missing"}, expectedChunks=${report.material.expectedChunkCount}, existingChunks=${report.material.existingMaterialChunkCount}`
        );
        stdout(
          `BullMQ Target State : found=${report.queue.jobFound}, state=${report.queue.state ?? "none"}, bullLockPresent=${report.queue.bullLockPresent}, recoveryLockPresent=${report.queue.recoveryLockPresent}`
        );
        stdout(`Preflight Verdict   : ${report.ready ? "READY FOR EXPLICIT --execute" : "BLOCKED"}`);
        if (report.warnings.length > 0) stdout(`Warnings            : ${report.warnings.join(" | ")}`);
        if (report.blockers.length > 0) stdout(`Blockers            : ${report.blockers.join(" | ")}`);
      }
      return report.ready ? 0 : 1;
    }

    const result = await executeIsolatedEmbeddingRecovery(
      {
        jobId: parsed.jobId,
        execute: true,
        confirmJobId: parsed.confirmJobId!,
        confirmMaterialId: parsed.confirmMaterialId!,
      },
      deps
    );
    stdout(scrubRecoveryMessage(JSON.stringify(result, null, 2)));
    return result.ok ? 0 : 1;
  } catch (err) {
    stderr(
      scrubRecoveryMessage(
        JSON.stringify(
          {
            ok: false,
            code: err instanceof IsolatedRecoveryError ? err.code : "ERR_RECOVERY_FAILED",
            error: scrubRecoveryMessage(err instanceof Error ? err.message : String(err)),
          },
          null,
          2
        )
      )
    );
    return 1;
  } finally {
    if (cleanup) {
      await cleanup().catch(() => {});
    }
  }
}
