/**
 * Provider Usage, Cost Estimation, Abuse Protection & Emergency Controls.
 *
 * Clearly distinguishes estimated unit costs (`costSource: "ESTIMATED"`) from
 * verified provider billing (`costSource: "VERIFIED_PROVIDER"`).
 */

import type { EntitlementResourceType, EntitlementSourceType } from "@prisma/client";
import { db } from "@/lib/db";
import { sendDatadogMetric } from "@/lib/observability/datadog";
import { sendAzureMonitorMetric } from "@/lib/observability/azure-monitor";
import { rateLimit } from "@/lib/rate-limit";

export interface ModelRateUsdPerMillionTokens {
  inputPerMillion: number;
  outputPerMillion: number;
}

const DEFAULT_AI_RATES: Record<string, ModelRateUsdPerMillionTokens> = {
  "gemini-2.5-flash-lite": { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  "gemini-2.5-flash": { inputPerMillion: 0.3, outputPerMillion: 2.5 },
  "gemini-2.5-pro": { inputPerMillion: 1.25, outputPerMillion: 10.0 },
  "text-embedding-3-small": { inputPerMillion: 0.02, outputPerMillion: 0 },
};

const DEFAULT_STT_RATES_USD_PER_HOUR: Record<string, number> = {
  assemblyai: 0.37,
  openai: 0.36, // whisper-1 $0.006/min
};

export function estimateAICostUsd(input: {
  provider: string;
  model?: string | null;
  tokensInput?: number | null;
  tokensOutput?: number | null;
}): number {
  const modelKey = (input.model ?? "gemini-2.5-flash-lite").toLowerCase();
  const rate: ModelRateUsdPerMillionTokens =
    DEFAULT_AI_RATES[modelKey] ??
    (modelKey.includes("embedding")
      ? DEFAULT_AI_RATES["text-embedding-3-small"]
      : modelKey.includes("pro")
        ? DEFAULT_AI_RATES["gemini-2.5-pro"]
        : modelKey.includes("flash-lite")
          ? DEFAULT_AI_RATES["gemini-2.5-flash-lite"]
          : DEFAULT_AI_RATES["gemini-2.5-flash"]) ??
    { inputPerMillion: 0.3, outputPerMillion: 2.5 };

  const inTok = Math.max(0, input.tokensInput ?? 0);
  const outTok = Math.max(0, input.tokensOutput ?? 0);
  const usd = (inTok / 1_000_000) * rate.inputPerMillion + (outTok / 1_000_000) * rate.outputPerMillion;
  return Number(usd.toFixed(6));
}

export function estimateTranscriptionCostUsd(input: {
  provider: string;
  audioSeconds: number;
}): number {
  const key = input.provider.toLowerCase();
  const hourly = DEFAULT_STT_RATES_USD_PER_HOUR[key] ?? 0.37;
  const seconds = Math.max(0, input.audioSeconds);
  const usd = (seconds / 3600) * hourly;
  return Number(usd.toFixed(6));
}

export interface RecordProviderCostInput {
  userId: string;
  resourceType?: EntitlementResourceType | null;
  entitlementSource?: EntitlementSourceType | null;
  operation: string;
  provider: string;
  model?: string | null;
  providerRequestId?: string | null;
  jobId?: string | null;
  requestId?: string | null;
  reservationId?: string | null;
  tokensInput?: number | null;
  tokensOutput?: number | null;
  audioSeconds?: number | null;
  retryCount?: number;
  durationMs?: number | null;
  success: boolean;
  estimatedCostUsd?: number;
  actualCostUsd?: number | null;
  errorCategory?: string | null;
}

export async function recordProviderCostEvent(input: RecordProviderCostInput): Promise<void> {
  const estimatedCostUsd =
    typeof input.estimatedCostUsd === "number"
      ? input.estimatedCostUsd
      : typeof input.audioSeconds === "number"
        ? estimateTranscriptionCostUsd({ provider: input.provider, audioSeconds: input.audioSeconds })
        : estimateAICostUsd({
            provider: input.provider,
            model: input.model,
            tokensInput: input.tokensInput,
            tokensOutput: input.tokensOutput,
          });

  try {
    await db.providerCostEvent.create({
      data: {
        userId: input.userId,
        resourceType: input.resourceType ?? null,
        entitlementSource: input.entitlementSource ?? null,
        operation: input.operation,
        provider: input.provider,
        model: input.model ?? null,
        providerRequestId: input.providerRequestId ?? null,
        jobId: input.jobId ?? null,
        requestId: input.requestId ?? null,
        reservationId: input.reservationId ?? null,
        tokensInput: input.tokensInput ?? null,
        tokensOutput: input.tokensOutput ?? null,
        audioSeconds: input.audioSeconds ?? null,
        retryCount: input.retryCount ?? 0,
        durationMs: input.durationMs ?? null,
        success: input.success,
        estimatedCostUsd,
        actualCostUsd: input.actualCostUsd ?? null,
        costSource: typeof input.actualCostUsd === "number" ? "VERIFIED_PROVIDER" : "ESTIMATED",
        errorCategory: input.errorCategory ?? null,
      },
    });
  } catch (err) {
    console.warn("[cost-protection] failed to persist ProviderCostEvent", {
      operation: input.operation,
      provider: input.provider,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    void sendDatadogMetric("provider.estimated_cost_usd", estimatedCostUsd, {
      type: "count",
      tags: [
        `provider:${input.provider}`,
        `operation:${input.operation}`,
        `success:${String(input.success)}`,
      ],
    });
    void sendAzureMonitorMetric("provider.estimated_cost_usd", estimatedCostUsd, {
      properties: {
        provider: input.provider,
        operation: input.operation,
        success: String(input.success),
      },
    });
  } catch {
    // Non-blocking telemetry
  }
}

export class EmergencyControlActiveError extends Error {
  readonly status = 503;
  readonly code = "SERVICE_TEMPORARILY_RESTRICTED";
  constructor(
    public readonly controlKey: string,
    message: string
  ) {
    super(message);
    this.name = "EmergencyControlActiveError";
  }
}

export class CostAnomalyThrottleError extends Error {
  readonly status = 429;
  readonly code = "COST_ANOMALY_PROTECTION";
  constructor(message = "Unusually high usage velocity detected. Please pause briefly and try again.") {
    super(message);
    this.name = "CostAnomalyThrottleError";
  }
}

export type EmergencyControlKey =
  | "EMERGENCY_DISABLE_AI"
  | "EMERGENCY_DISABLE_TRANSCRIPTION"
  | "EMERGENCY_DISABLE_UPLOADS"
  | "EMERGENCY_DISABLE_BILLING_CHECKOUT";

function resolveEmergencyEnvFlag(key: EmergencyControlKey): boolean {
  const val = process.env[key]?.trim().toLowerCase();
  return val === "true" || val === "1";
}

/**
 * Checks transparent emergency kill-switches (env or DB `BillingSystemControl`)
 * and abuse velocity limits before executing high-cost provider operations.
 * Does NOT silently alter user quotas — always fails transparently with reason.
 */
export async function assertCostProtectionClear(input: {
  userId: string;
  controlKey: EmergencyControlKey;
  operation: string;
  burstRateLimit?: { limit: number; windowSeconds: number };
}): Promise<void> {
  if (resolveEmergencyEnvFlag(input.controlKey)) {
    throw new EmergencyControlActiveError(
      input.controlKey,
      `This service is temporarily paused for operational cost protection (${input.controlKey}). Your quotas and credits remain safe.`
    );
  }

  try {
    const control = await db.billingSystemControl.findUnique({
      where: { key: input.controlKey },
    });
    if (control?.enabled) {
      throw new EmergencyControlActiveError(
        input.controlKey,
        control.reason?.trim() ||
          "This service is temporarily paused by an operational safeguard. Your quotas and credits remain safe."
      );
    }
  } catch (err) {
    if (err instanceof EmergencyControlActiveError) throw err;
    // Fail open if BillingSystemControl table is not yet migrated in a drifted test env
  }

  if (input.burstRateLimit) {
    const rl = await rateLimit(`cost-guard:${input.operation}:${input.userId}`, input.burstRateLimit);
    if (!rl.success) {
      throw new CostAnomalyThrottleError();
    }
  }

  // Optional daily spend anomaly guard (configurable via env, default generous $25/day per user)
  const maxDailyUsd = Number(process.env.ZENOTE_DAILY_USER_COST_CAP_USD ?? "25");
  if (Number.isFinite(maxDailyUsd) && maxDailyUsd > 0) {
    try {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const agg = await db.providerCostEvent.aggregate({
        where: { userId: input.userId, createdAt: { gte: since } },
        _sum: { estimatedCostUsd: true },
      });
      const spent = agg._sum.estimatedCostUsd ?? 0;
      if (spent >= maxDailyUsd) {
        void sendAzureMonitorMetric("billing.cost_anomaly_triggered", 1, {
          properties: { userId: input.userId, operation: input.operation },
        });
        throw new CostAnomalyThrottleError(
          "Daily safety spending threshold reached for automated protection. Please contact support if you need higher burst capacity."
        );
      }
    } catch (err) {
      if (err instanceof CostAnomalyThrottleError) throw err;
    }
  }
}
