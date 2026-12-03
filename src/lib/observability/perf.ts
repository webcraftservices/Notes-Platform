import type { NextResponse } from "next/server";
import { sanitizeTelemetryProperties } from "@/lib/observability/azure-monitor";
import { logRuntimeEvent, redactSensitiveText } from "@/lib/queue/logger";

const MAX_RECORDED_PHASES = 16;
const DEFAULT_SLOW_THRESHOLD_MS = 1_000;

function sanitizePhaseName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || "phase";
}

function roundMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs < 0) return 0;
  return Math.round(durationMs * 100) / 100;
}

export function isPerfLoggingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (env.ZENOTE_PERF_LOG === "true") return true;
  if (env.ZENOTE_PERF_LOG === "false") return false;
  if (env.NODE_ENV === "test") return false;
  return env.NODE_ENV === "development";
}

export function isServerTimingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.ZENOTE_SERVER_TIMING !== "false";
}

function resolveSlowThresholdMs(
  explicit?: number,
  env: Record<string, string | undefined> = process.env
): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  const raw = Number(env.ZENOTE_PERF_SLOW_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return DEFAULT_SLOW_THRESHOLD_MS;
}

export interface PhaseTimer {
  readonly operation: string;
  measure<T>(phaseName: string, fn: () => Promise<T> | T): Promise<T>;
  record(phaseName: string, durationMs: number): void;
  totalMs(): number;
  getPhases(): Record<string, number>;
  toServerTimingHeader(): string;
  emit(context?: Record<string, unknown>): void;
}

export function createPhaseTimer(
  operation: string,
  options: {
    service?: "zenote-web" | "zenote-worker" | "zenote-queue";
    slowThresholdMs?: number;
  } = {}
): PhaseTimer {
  const startedAt = performance.now();
  const service = options.service ?? "zenote-web";
  const phases = new Map<string, number>();

  const record = (phaseName: string, durationMs: number): void => {
    const key = sanitizePhaseName(phaseName);
    if (!phases.has(key) && phases.size >= MAX_RECORDED_PHASES) {
      return;
    }
    const prev = phases.get(key) ?? 0;
    phases.set(key, roundMs(prev + roundMs(durationMs)));
  };

  const measure = async <T>(phaseName: string, fn: () => Promise<T> | T): Promise<T> => {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      record(phaseName, performance.now() - t0);
    }
  };

  const totalMs = (): number => roundMs(performance.now() - startedAt);

  const getPhases = (): Record<string, number> => Object.fromEntries(phases.entries());

  const toServerTimingHeader = (): string => {
    const parts: string[] = [];
    for (const [k, v] of phases.entries()) {
      parts.push(`${k};dur=${v}`);
    }
    parts.push(`total;dur=${totalMs()}`);
    return parts.join(", ");
  };

  const emit = (context: Record<string, unknown> = {}): void => {
    const total = totalMs();
    const slowThreshold = resolveSlowThresholdMs(options.slowThresholdMs);
    const shouldLog =
      isPerfLoggingEnabled() ||
      (process.env.NODE_ENV !== "test" &&
        process.env.ZENOTE_PERF_LOG !== "false" &&
        total >= slowThreshold);

    if (!shouldLog) return;

    const safeContext = sanitizeTelemetryProperties(context);
    const safeOp = redactSensitiveText(operation);
    logRuntimeEvent("info", {
      service,
      event: "perf_timing",
      operation: safeOp,
      durationMs: total,
      phases: getPhases(),
      ...safeContext,
    });
  };

  return {
    operation,
    measure,
    record,
    totalMs,
    getPhases,
    toServerTimingHeader,
    emit,
  };
}

export function attachServerTiming<T extends NextResponse>(res: T, timer: PhaseTimer): T {
  if (!isServerTimingEnabled()) return res;
  try {
    const headerValue = timer.toServerTimingHeader();
    if (headerValue) {
      res.headers.set("Server-Timing", headerValue);
    }
  } catch {
    // Non-fatal: never disturb API response semantics if headers are immutable
  }
  return res;
}
