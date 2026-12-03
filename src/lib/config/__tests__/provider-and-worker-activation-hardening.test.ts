import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderCredential } from "@/lib/config/credential-hygiene";
import {
  validateProviderConfiguration,
  validateRuntimeConfiguration,
} from "@/lib/config/production-validation";
import { redactSensitiveText } from "@/lib/queue/logger";
import {
  isStandaloneWorkerEnabled,
  resolveWorkerMode,
} from "@/lib/queue/connection";
import { createOpenAIEmbeddingService } from "@/lib/services/embedding-openai";
import { resolveGeminiAuthConfig } from "@/lib/services/ai-gemini";
import { createAssemblyAIService } from "@/lib/services/speech-assemblyai";
import { createOpenAIWhisperService } from "@/lib/services/speech-openai";
import { ServiceNotConfiguredError } from "@/lib/services/interfaces";

describe("Provider Configuration, Placeholder Hygiene & Worker Activation Hardening", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.AI_PROVIDER;
    delete process.env.EMBEDDING_PROVIDER;
    delete process.env.SPEECH_PROVIDER;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GOOGLE_AI_API_KEY;
    delete process.env.ASSEMBLYAI_API_KEY;
    delete process.env.WORKER_ENABLED;
    delete process.env.BULLMQ_WORKER_ENABLED;
    delete process.env.BULLMQ_DEDICATED_WORKER;
    delete process.env.BULLMQ_EMBEDDED_WORKER;
    delete process.env.BULLMQ_EMBEDDED_MAINTENANCE;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("identifies template placeholder credentials without flagging real-shaped or unit-test tokens", () => {
    expect(isPlaceholderCredential("YOUR_EXISTING_OPENAI_KEY")).toBe(true);
    expect(isPlaceholderCredential("your-api-key-here")).toBe(true);
    expect(isPlaceholderCredential("replace-with-a-random-32-byte-secret")).toBe(true);
    expect(isPlaceholderCredential("placeholder-not-a-real-secret")).toBe(true);
    expect(isPlaceholderCredential("<insert-key>")).toBe(true);

    expect(isPlaceholderCredential("")).toBe(false);
    expect(isPlaceholderCredential("sk-test-placeholder")).toBe(false);
    expect(isPlaceholderCredential("AIza-hybrid-fallback-key")).toBe(false);
    expect(isPlaceholderCredential("84729104abcdef1234567890abcdef12")).toBe(false);
  });

  it("validates configured AI, embedding, and speech providers cleanly without mutating unset Compose environments", () => {
    // Offline Compose/CI mode leaves provider vars unset
    expect(validateProviderConfiguration({})).toEqual({
      ok: true,
      errors: [],
      warnings: [],
    });

    // Rejects unsupported AI_PROVIDER and placeholder OPENAI_API_KEY
    const broken = validateProviderConfiguration({
      AI_PROVIDER: "anthropic",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_API_KEY: "YOUR_EXISTING_OPENAI_KEY",
      SPEECH_PROVIDER: "assemblyai",
      ASSEMBLYAI_API_KEY: "real-shaped-assemblyai-key-32ch",
    });
    expect(broken.ok).toBe(false);
    expect(broken.errors.some((e) => e.includes('AI_PROVIDER="anthropic"'))).toBe(true);
    expect(broken.errors.some((e) => e.includes("OPENAI_API_KEY"))).toBe(true);
    expect(JSON.stringify(broken)).not.toContain("YOUR_EXISTING_OPENAI_KEY");
    expect(JSON.stringify(broken)).not.toContain("real-shaped-assemblyai-key-32ch");

    // Passes when supported providers have non-placeholder credentials
    const healthy = validateProviderConfiguration({
      AI_PROVIDER: "gemini",
      GOOGLE_AI_API_KEY: "AIzaSyValidNonPlaceholderKey123456",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_API_KEY: "sk-proj-ValidNonPlaceholderKey123456",
      SPEECH_PROVIDER: "assemblyai",
      ASSEMBLYAI_API_KEY: "84729104abcdef1234567890abcdef12",
    });
    expect(healthy.ok).toBe(true);
    expect(healthy.errors).toEqual([]);

    // Non-strict worker validation also surfaces broken configured providers
    const nonStrictWorker = validateRuntimeConfiguration({
      role: "worker",
      env: {
        NODE_ENV: "production",
        EMBEDDING_PROVIDER: "openai",
        OPENAI_API_KEY: "YOUR_EXISTING_KEY",
      },
    });
    expect(nonStrictWorker.ok).toBe(false);
    expect(nonStrictWorker.errors.some((e) => e.includes("OPENAI_API_KEY"))).toBe(true);
  });

  it("fails closed in provider service factories when template placeholder keys are configured", () => {
    process.env.OPENAI_API_KEY = "YOUR_EXISTING_OPENAI_KEY";
    expect(() => createOpenAIEmbeddingService()).toThrow(ServiceNotConfiguredError);
    expect(() => createOpenAIWhisperService()).toThrow(ServiceNotConfiguredError);

    process.env.ASSEMBLYAI_API_KEY = "replace-with-assemblyai-key";
    expect(() => createAssemblyAIService()).toThrow(ServiceNotConfiguredError);

    expect(() =>
      resolveGeminiAuthConfig({
        GEMINI_AUTH_MODE: "api_key",
        GOOGLE_AI_API_KEY: "your_gemini_key",
      })
    ).toThrow(ServiceNotConfiguredError);
  });

  it("redacts OpenAI/Anthropic/Google API key shapes from structured runtime logs", () => {
    const scrubbed = redactSensitiveText(
      "Upstream 401 for sk-proj-abc123def456 and sk-ant-secret99999 and AIzaSyAbCdEfGhIjKlMnOpQrSt"
    );
    expect(scrubbed).not.toContain("sk-proj-abc123def456");
    expect(scrubbed).not.toContain("sk-ant-secret99999");
    expect(scrubbed).not.toContain("AIzaSyAbCdEfGhIjKlMnOpQrSt");
    expect(scrubbed).toContain("<redacted_api_key>");
  });

  it("reports workerMode='disabled' in queue health and blocks startProcessingWorker when disabled or provider-invalid", async () => {
    process.env.BULLMQ_DEDICATED_WORKER = "false";
    process.env.BULLMQ_EMBEDDED_WORKER = "false";
    expect(resolveWorkerMode(process.env)).toBe("disabled");

    const { checkQueueHealth, startProcessingWorker } = await import("@/lib/queue/worker");
    const health = await checkQueueHealth();
    expect(health.workerMode).toBe("disabled");
    expect(health.workerActive).toBe(false);

    // Explicit kill switch blocks worker activation
    process.env.WORKER_ENABLED = "false";
    expect(isStandaloneWorkerEnabled(process.env)).toBe(false);
    expect(await startProcessingWorker()).toBeNull();

    // Invalid/placeholder provider configuration blocks worker activation even when WORKER_ENABLED is unset
    delete process.env.WORKER_ENABLED;
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "YOUR_EXISTING_KEY";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await startProcessingWorker()).toBeNull();
      expect(JSON.stringify(errorSpy.mock.calls)).toContain("worker_activation_blocked_invalid_providers");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("YOUR_EXISTING_KEY");
    } finally {
      errorSpy.mockRestore();
    }
  }, 15000);

  it("prevents instrumentation startup from running embedded worker or recovery when configured providers are invalid", async () => {
    const startProcessingWorker = vi.fn();
    const startMaintenanceSchedulers = vi.fn();
    const runSequentialStartupRecovery = vi.fn();

    vi.doMock("@/lib/cloud/key-vault", () => ({
      hydrateEnvFromAzureKeyVault: vi.fn().mockResolvedValue({ attempted: false }),
    }));
    vi.doMock("@/lib/queue/worker", () => ({
      startProcessingWorker,
      startMaintenanceSchedulers,
    }));
    vi.doMock("@/lib/queue/startup-recovery", () => ({
      runSequentialStartupRecovery,
    }));

    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-server";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    process.env.AI_PROVIDER = "anthropic";
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "YOUR_EXISTING_KEY";

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { register } = await import("@/instrumentation");
      await register();

      expect(startProcessingWorker).not.toHaveBeenCalled();
      expect(runSequentialStartupRecovery).not.toHaveBeenCalled();
      expect(startMaintenanceSchedulers).not.toHaveBeenCalled();
      expect(JSON.stringify(errorSpy.mock.calls)).toContain(
        "embedded_worker_skipped_invalid_provider_config"
      );
    } finally {
      errorSpy.mockRestore();
    }
  }, 15000);

  it("refuses standalone worker boot with invalid providers and skips maintenance when WORKER_ENABLED=false", async () => {
    const startProcessingWorker = vi.fn().mockResolvedValue(null);
    const startMaintenanceSchedulers = vi.fn();
    const logRuntimeEvent = vi.fn();

    vi.doMock("@/lib/cloud/key-vault", () => ({
      hydrateEnvFromAzureKeyVault: vi.fn().mockResolvedValue({ attempted: false }),
    }));
    vi.doMock("@/lib/db", () => ({
      db: {
        $queryRaw: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
        $disconnect: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/queue/worker", () => ({
      checkQueueHealth: vi.fn(),
      getWorkerInstanceId: () => "test-worker",
      isWorkerDraining: () => false,
      isWorkerRedisReady: () => false,
      startMaintenanceSchedulers,
      startProcessingWorker,
      stopProcessingWorker: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/queue/logger", () => ({ logRuntimeEvent }));

    process.env.AI_PROVIDER = "anthropic";
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "YOUR_EXISTING_KEY";

    const { runStandaloneWorker } = await import("@/workers/index");
    await expect(runStandaloneWorker()).rejects.toThrow(/invalid provider configuration/i);
    expect(startProcessingWorker).not.toHaveBeenCalled();
    expect(startMaintenanceSchedulers).not.toHaveBeenCalled();

    // Now test explicit WORKER_ENABLED=false with unset providers: skips worker & maintenance schedulers cleanly
    vi.resetModules();
    vi.doMock("@/lib/cloud/key-vault", () => ({
      hydrateEnvFromAzureKeyVault: vi.fn().mockResolvedValue({ attempted: false }),
    }));
    vi.doMock("@/lib/db", () => ({
      db: {
        $queryRaw: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
        $disconnect: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/queue/worker", () => ({
      checkQueueHealth: vi.fn(),
      getWorkerInstanceId: () => "test-worker",
      isWorkerDraining: () => false,
      isWorkerRedisReady: () => false,
      startMaintenanceSchedulers,
      startProcessingWorker,
      stopProcessingWorker: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/queue/logger", () => ({ logRuntimeEvent }));

    delete process.env.AI_PROVIDER;
    delete process.env.EMBEDDING_PROVIDER;
    delete process.env.OPENAI_API_KEY;
    process.env.WORKER_ENABLED = "false";

    const { runStandaloneWorker: runDisabledWorker } = await import("@/workers/index");
    const runtime = await runDisabledWorker();
    expect(runtime.worker).toBeNull();
    expect(startProcessingWorker).not.toHaveBeenCalled();
    expect(startMaintenanceSchedulers).not.toHaveBeenCalled();
    expect(logRuntimeEvent).toHaveBeenCalledWith(
      "warn",
      expect.objectContaining({ event: "worker_disabled_by_config" })
    );
  });
});
