declare module "*backfill-embeddings.mjs" {
  export function normalizeVector(vec: number[]): number[];
  export function generateSyntheticUnitVector(seedStr: string, dimensions?: number): number[];
  export function validateVector(vec: unknown, expectedDim?: number): boolean;
  export class IncompatibleCheckpointError extends Error {}
  export class BackfillProcessLockedError extends Error {}
  export class CheckpointManager {
    checkpointPath: string;
    constructor(checkpointPath?: string);
    load(expectedScope?: any): any;
    save(state: any): void;
    reset(): void;
  }
  export class BackfillLockManager {
    lockPath: string;
    staleLockTimeoutMs: number;
    constructor(lockPath?: string, options?: { staleLockTimeoutMs?: number });
    acquire(): void;
    release(): void;
  }
  export function embedBatchWithRetry(...args: any[]): Promise<any>;
  export function runEmbeddingBackfill(...args: any[]): Promise<any>;
}
