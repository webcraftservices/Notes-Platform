/**
 * Process-wide embedded BullMQ worker readiness tracker.
 *
 * Uses `globalThis` (`Symbol.for`) instead of module-local variables so Next.js
 * server/instrumentation chunks and API route bundles observe the exact same
 * embedded worker registration, draining state, and Redis readiness state
 * without circular imports or extra Redis round-trips.
 */

export interface EmbeddedWorkerStateProvider {
  isActive: () => boolean;
  isDraining: () => boolean;
  isRedisReady: () => boolean;
}

interface EmbeddedWorkerStateGlobal {
  provider: EmbeddedWorkerStateProvider | null;
}

const EMBEDDED_WORKER_STATE_SYMBOL = Symbol.for("zenote.queue.embeddedWorkerState");

function getGlobalEmbeddedWorkerState(): EmbeddedWorkerStateGlobal {
  const globalObj = globalThis as unknown as {
    [EMBEDDED_WORKER_STATE_SYMBOL]?: EmbeddedWorkerStateGlobal;
  };
  if (!globalObj[EMBEDDED_WORKER_STATE_SYMBOL]) {
    globalObj[EMBEDDED_WORKER_STATE_SYMBOL] = { provider: null };
  }
  return globalObj[EMBEDDED_WORKER_STATE_SYMBOL];
}

export function setEmbeddedWorkerState(provider: EmbeddedWorkerStateProvider | null): void {
  getGlobalEmbeddedWorkerState().provider = provider;
}

export function isEmbeddedWorkerRegistered(): boolean {
  return Boolean(getGlobalEmbeddedWorkerState().provider?.isActive());
}

/**
 * True ONLY when an embedded BullMQ worker is actively started in this process,
 * not draining for shutdown, and its Redis connection is currently `"ready"`.
 */
export function isEmbeddedWorkerReady(): boolean {
  const { provider } = getGlobalEmbeddedWorkerState();
  if (!provider) return false;
  return provider.isActive() && !provider.isDraining() && provider.isRedisReady();
}

export function _resetEmbeddedWorkerStateForTesting(): void {
  getGlobalEmbeddedWorkerState().provider = null;
}
