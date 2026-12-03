# Isolated Single-Job Embedding Recovery Runbook (`4-pBdsLeD8BdFeiqf1UySXyb`)

> **Milestone Status (Current):**
> 1. **Implementation completed:** [isolated-embedding-recovery.ts](../src/lib/queue/isolated-embedding-recovery.ts) & [recover-stranded-embedding-job.ts](../scripts/recover-stranded-embedding-job.ts)
> 2. **Automated hermetic tests completed:** [isolated-embedding-recovery.test.ts](../src/lib/queue/__tests__/isolated-embedding-recovery.test.ts)
> 3. **Preflight readiness verification:** Ready for read-only CLI preflight against `.env.local`
> 4. **Live recovery execution:** **NOT EXECUTED** (target job `4-pBdsLeD8BdFeiqf1UySXyb` remains `RUNNING` in PostgreSQL and `active` without lock in BullMQ)
> 5. **Authorization gate:** Live execution requires separate explicit operator authorization before invoking `--execute`.

---

## 1. Why the Job Is Stranded & Prior Audit Findings

During earlier infrastructure work before Azure embeddings were active, `ProcessingJob` `4-pBdsLeD8BdFeiqf1UySXyb` (`EMBEDDING` for PDF `Material` `OPXWSh8LBmVOMppZSse7o`) started on `2026-11-27T10:44:01Z` and was interrupted mid-flight:

- **PostgreSQL:** `status = RUNNING`, `progress = 0`, `attempts = 0` (`maxAttempts = 3`), `workerId = null`, `queueJobId = null`, `error = null`, `completedAt = null`. Associated material `OPXWSh8LBmVOMppZSse7o` is `PDF`, `status = READY`, `deletedAt = null`, with `11` extracted pages persisted and `0` `MaterialChunk` rows (`0` `NoteChunk`, `0` `UsageRecord`).
- **Redis / BullMQ (`zenote-processing-jobs`):** Job `EMBEDDING_4-pBdsLeD8BdFeiqf1UySXyb` remains in Redis `active` state with `attemptsMade = 0`, while its worker lock key (`bull:zenote-processing-jobs:EMBEDDING_4-pBdsLeD8BdFeiqf1UySXyb:lock`) is expired/absent (`pttl = -2`).
- **Azure Embeddings:** Live smoke testing confirmed `EMBEDDING_PROVIDER="azure"` (`text-embedding-3-small`, API version `2024-06-01`) returns `1536`-dimensional vectors cleanly.

## 2. Why Ordinary Worker & Direct Calls Were Unsafe

1. **Ordinary Worker (`src/workers/index.ts` / `startProcessingWorker`):**
   - Instantiates an unrestricted BullMQ `Worker` on `zenote-processing-jobs` (`concurrency: 3`) with **no single-job allowlist**, risking pickup of unrelated jobs if web producers enqueue concurrently.
   - Starts global maintenance loops (`runStartupReconciliationPass`, 5-minute reconciliation timer, 6-hour Google Drive watch-channel renewal, 24-hour job retention cleanup, and `retryPendingOrphanStorageCleanups`).
2. **Stalled BullMQ Recovery Without Pre-Transition (`claimJob` trap):**
   - `runEmbeddingJob()` calls `claimJob(jobId)`, which requires `ProcessingJob.status === "QUEUED"`. On a `RUNNING` row, `claimJob()` returns `false` and `runEmbeddingJob()` returns silently. In `worker.ts`, if `settledJob.status` is still `"RUNNING"`, the worker treats it as non-failed and marks BullMQ `completed` with `0` chunks (**false-success settlement**).
3. **Blind Direct `runEmbeddingJob()` Call:**
   - Calling `runEmbeddingJob` directly fails `claimJob()` on `RUNNING` and never settles the orphaned `"active"` BullMQ entry in Redis.

## 3. How the Isolated Recovery Mechanism Works

Implemented in [src/lib/queue/isolated-embedding-recovery.ts](../src/lib/queue/isolated-embedding-recovery.ts) and [scripts/recover-stranded-embedding-job.ts](../scripts/recover-stranded-embedding-job.ts):

- **Strict Target Allowlist & Confirmations:**
  - Accepts only single explicitly passed `--job-id`; rejects missing/malformed IDs, `--all`, wildcards, comma lists, or unexpected job IDs outside `STRANDED_EMBEDDING_RECOVERY_ALLOWLIST` (`jobId: 4-pBdsLeD8BdFeiqf1UySXyb`, `EMBEDDING`, `materialId: OPXWSh8LBmVOMppZSse7o`, `PDF`, `READY`).
  - Defaults strictly to read-only `--preflight` (`--dry-run`). Execution requires `--execute --confirm-job-id=4-pBdsLeD8BdFeiqf1UySXyb --confirm-material-id=OPXWSh8LBmVOMppZSse7o`.
- **Dual Ownership-Verified Redis Locking:**
  - Acquires `zenote:recovery:lock:zenote-processing-jobs:4-pBdsLeD8BdFeiqf1UySXyb` via `SET ... NX PX 120000` (fails closed if held) with periodic Lua compare-and-pexpire renewal.
  - Verifies BullMQ `bull:zenote-processing-jobs:EMBEDDING_4-pBdsLeD8BdFeiqf1UySXyb:lock` is absent, acquires it via `SET ... NX PX`, re-checks BullMQ job state is still `"active"` post-lock, and renews via `job.extendLock()`.
  - Lock cleanup in `finally` always uses atomic Lua compare-and-del (`GET == token` -> `DEL`) so another worker's lock can never be deleted.
- **Single-Row Atomic DB Transition (`RUNNING` -> `QUEUED`):**
  - Never runs global `reconcileStrandedProcessingJobs()`. Updates **only** `ProcessingJob` `id = '4-pBdsLeD8BdFeiqf1UySXyb'` matching expected `type`, `materialId`, `userId`, `status = 'RUNNING'`, optimistic `attempts`, `startedAt`, and non-deleted `Material`, setting `status = 'QUEUED'`, `startedAt = null`, `workerId = null`, `attempts = attempts + 1`, `error = null`. Fails closed if `count !== 1`.
- **Isolated Embedding Execution & DB-Grounded Settlement:**
  - Invokes only `runEmbeddingJob('4-pBdsLeD8BdFeiqf1UySXyb')` (chunking via `chunkPagedText`, Azure `getEmbeddingService().embed()` expecting `1536` dims, `recordAIUsage()`, advisory lock `chunks:OPXWSh8LBmVOMppZSse7o`, atomic `completeJobWithin`, `materialChunk.deleteMany` + batch insert).
  - Re-reads Postgres directly after `runEmbeddingJob`: settles BullMQ via `job.moveToCompleted(..., token, false)` **only** when `ProcessingJob.status === 'SUCCEEDED'`, `completedAt !== null`, `chunkCount >= expectedChunkCount > 0`, and all chunks have non-null `embedding`. Passing `fetchNext = false` guarantees no other queue job is popped.
  - If Postgres ended `FAILED` or `CANCELLED`, settles active BullMQ entry via `job.moveToFailed(new UnrecoverableError(...), token, false)`. If Postgres stayed `QUEUED`/`RUNNING` (pipeline no-op / incomplete), refuses completion, marks DB `FAILED`, and exits non-zero.

## 4. What This Mechanism Is NOT Allowed to Do

- Must never instantiate an unrestricted BullMQ `Worker` or start scheduled maintenance timers.
- Must never call `dispatchProcessingJob`, `reconcileStrandedProcessingJobs`, `retryPendingOrphanStorageCleanups`, `renewExpiringWatchChannels`, or `pruneCompletedProcessingJobs`.
- Must never call `AIService`, `SpeechService`, R2 object storage, or touch unrelated `ProcessingJob` / `Material` / `MaterialChunk` rows.
- Must never flush queues or blindly delete another worker's BullMQ lock.

## 5. Future Pre-Execution, Recovery & Verification Procedure

> **Do NOT run `--execute` until live authorization is granted.**

1. **Sanitized Read-Only Preflight (Safe Any Time):**
   ```powershell
   node ./node_modules/tsx/dist/cli.mjs scripts/recover-stranded-embedding-job.ts --job-id=4-pBdsLeD8BdFeiqf1UySXyb --preflight --json
   ```
   Verify `ready: true`, `blockers: []`, `provider.valid: true`, `job.status === "RUNNING"`, `queue.state === "active"`, `queue.bullLockPresent === false`, `queue.recoveryLockPresent === false`.

2. **Controlled Single-Job Execution (Requires Explicit Authorization):**
   ```powershell
   node ./node_modules/tsx/dist/cli.mjs scripts/recover-stranded-embedding-job.ts --job-id=4-pBdsLeD8BdFeiqf1UySXyb --execute --confirm-job-id=4-pBdsLeD8BdFeiqf1UySXyb --confirm-material-id=OPXWSh8LBmVOMppZSse7o --json
   ```
   Aborts immediately on exit code `1` if any preflight blocker, concurrent lock, DB CAS mismatch, or queue state shift occurs.

3. **Post-Recovery Read-Only Verification:**
   - Re-run `--preflight` or read-only audit to verify:
     - `ProcessingJob` `4-pBdsLeD8BdFeiqf1UySXyb`: `status = SUCCEEDED`, `attempts = 1`, `completedAt != null`.
     - `MaterialChunk` for `OPXWSh8LBmVOMppZSse7o`: expected chunk count > 0, all rows have non-null `vector(1536)` `embedding`.
     - `UsageRecord`: `AI_REQUEST` + `AI_TOKENS_INPUT` recorded with `provider: "azure"`.
     - BullMQ queue `zenote-processing-jobs`: `EMBEDDING_4-pBdsLeD8BdFeiqf1UySXyb` moved to `completed` (`active: 0`, `waiting: 0`, locks cleared).
