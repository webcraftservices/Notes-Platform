import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APIError,
  APIConnectionError,
  APIConnectionTimeoutError,
  AzureOpenAI,
} from "openai";
import type {
  EmbeddingCreateParams,
  CreateEmbeddingResponse,
} from "openai/resources/embeddings";
import {
  createAzureOpenAIEmbeddingService,
  normalizeAndValidateAzureEndpoint,
  resolveAzureEmbeddingConfig,
} from "@/lib/services/embedding-azure";
import { EMBEDDING_DIMENSIONS, getEmbeddingService } from "@/lib/services/embedding";
import {
  OpenAIEmbeddingService,
  type EmbeddingsClient,
} from "@/lib/services/embedding-openai";
import {
  AIProviderUnavailableError,
  ServiceNotConfiguredError,
} from "@/lib/services/interfaces";
import {
  validateProviderConfiguration,
  validateRuntimeConfiguration,
} from "@/lib/config/production-validation";
import { redactSensitiveText } from "@/lib/queue/logger";

function makeVector(fill: number, length = EMBEDDING_DIMENSIONS): number[] {
  return Array.from({ length }, () => fill);
}

const VALID_AZURE_ENV: Record<string, string | undefined> = {
  EMBEDDING_PROVIDER: "azure",
  AZURE_OPENAI_ENDPOINT: "https://zenote-test-res.openai.azure.com/",
  AZURE_OPENAI_API_KEY: "fake-azure-key-0123456789abcdef01234567",
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "zenote-embed-small",
  AZURE_OPENAI_API_VERSION: "2024-06-01",
};

describe("Azure OpenAI Embedding Provider — Config & Endpoint Validation", () => {
  it("normalizes trailing slashes and an accidental /openai suffix while accepting valid Azure resource hosts", () => {
    expect(
      normalizeAndValidateAzureEndpoint("https://my-resource.openai.azure.com///")
    ).toBe("https://my-resource.openai.azure.com");
    expect(
      normalizeAndValidateAzureEndpoint("https://my-resource.cognitiveservices.azure.com/")
    ).toBe("https://my-resource.cognitiveservices.azure.com");
    expect(
      normalizeAndValidateAzureEndpoint("https://my-resource.openai.azure.com/openai/")
    ).toBe("https://my-resource.openai.azure.com");
  });

  it("rejects non-HTTPS, placeholders, embedded creds, query strings, unsafe hosts, and unsupported paths", () => {
    for (const bad of [
      undefined,
      "",
      "http://my-resource.openai.azure.com/",
      "https://<your-resource>.openai.azure.com/",
      "https://your-resource.openai.azure.com/",
      "https://user:secret@my-resource.openai.azure.com/",
      "https://my-resource.openai.azure.com/?api-version=2024-06-01",
      "https://my-resource.openai.azure.com/#frag",
      "https://localhost:8443/",
      "https://127.0.0.1/",
      "https://169.254.169.254/",
      "https://my-resource.inference.ai.azure.com/",
      "https://my-resource.openai.azure.com/openai/deployments/dep1/embeddings",
      "https://my-resource.openai.azure.com/openai/v1/",
      "https://my-resource.services.ai.azure.com/models",
    ]) {
      expect(() => normalizeAndValidateAzureEndpoint(bad)).toThrow();
    }
  });

  it("rejects missing or placeholder keys, deployments, and invalid API versions without exposing values", () => {
    expect(() =>
      createAzureOpenAIEmbeddingService({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_API_KEY: "replace-with-azure-key",
      })
    ).toThrow(ServiceNotConfiguredError);

    expect(() =>
      createAzureOpenAIEmbeddingService({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_API_KEY: "YOUR_EXISTING_AZURE_KEY",
      })
    ).toThrow(ServiceNotConfiguredError);

    expect(() =>
      createAzureOpenAIEmbeddingService({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "dep/with/slash",
      })
    ).toThrow(ServiceNotConfiguredError);

    expect(() =>
      createAzureOpenAIEmbeddingService({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_API_VERSION: "bad version with spaces",
      })
    ).toThrow(ServiceNotConfiguredError);
  });

  it("derives distinct telemetry model name when AZURE_OPENAI_EMBEDDING_MODEL is set, or safe deployment label when unset", () => {
    const inferred = resolveAzureEmbeddingConfig(VALID_AZURE_ENV);
    expect(inferred.modelName).toBe("azure-deployment:zenote-embed-small");
    expect(inferred.sendDimensions).toBe(true);

    const explicit = resolveAzureEmbeddingConfig({
      ...VALID_AZURE_ENV,
      AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-3-small",
    });
    expect(explicit.modelName).toBe("text-embedding-3-small");
    expect(explicit.sendDimensions).toBe(true);
  });

  it("enforces AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS compatibility cleanly", () => {
    expect(
      resolveAzureEmbeddingConfig({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS: "false",
      }).sendDimensions
    ).toBe(false);

    expect(
      resolveAzureEmbeddingConfig({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-ada-002",
      }).sendDimensions
    ).toBe(false);

    expect(() =>
      resolveAzureEmbeddingConfig({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-ada-002",
        AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS: "true",
      })
    ).toThrow(/incompatible/i);

    expect(() =>
      resolveAzureEmbeddingConfig({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-3-large",
        AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS: "false",
      })
    ).toThrow(/1536/);

    expect(() =>
      resolveAzureEmbeddingConfig({
        ...VALID_AZURE_ENV,
        AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS: "maybe",
      })
    ).toThrow();
  });
});

describe("Azure OpenAI Embedding Provider — SDK Client & Response Contract", () => {
  it("constructs official AzureOpenAI client with deployment path, api-version query, api-key auth, bounded timeout/retries, and zero leaked secrets", async () => {
    const service = createAzureOpenAIEmbeddingService({
      ...VALID_AZURE_ENV,
      AZURE_OPENAI_EMBEDDING_MODEL: "text-embedding-3-small",
    });

    expect(service.providerName).toBe("azure");
    expect(service.modelName).toBe("text-embedding-3-small");
    expect(service.dimensions).toBe(1536);

    const internalClient = (
      service as unknown as {
        client: AzureOpenAI & { timeout: number; maxRetries: number };
      }
    ).client;
    expect(internalClient).toBeInstanceOf(AzureOpenAI);
    expect(internalClient.deploymentName).toBe("zenote-embed-small");
    expect(internalClient.apiVersion).toBe("2024-06-01");
    expect(internalClient.timeout).toBeLessThanOrEqual(60_000);
    expect(internalClient.maxRetries).toBeLessThanOrEqual(1);

    const built = await internalClient.buildRequest({
      method: "post",
      path: "/embeddings",
      body: {
        model: "zenote-embed-small",
        input: ["hello world"],
        dimensions: 1536,
      },
    });
    expect(built.url).toBe(
      "https://zenote-test-res.openai.azure.com/openai/deployments/zenote-embed-small/embeddings?api-version=2024-06-01"
    );
    expect(built.req.headers.get("api-key")).toBe(VALID_AZURE_ENV.AZURE_OPENAI_API_KEY);
    expect(built.req.headers.get("authorization")).toBeNull();
  });

  it("batches >100 inputs, sorts out-of-order responses, propagates totalTokens/null, rejects wrong dims/cardinality, and maps Azure errors cleanly", async () => {
    const create = vi.fn(async (body: EmbeddingCreateParams): Promise<CreateEmbeddingResponse> => {
      const inputs = body.input as string[];
      expect(body.model).toBe("zenote-embed-small");
      expect(body.dimensions).toBe(1536);
      return {
        data: [...inputs]
          .map((_, index) => ({
            index,
            object: "embedding" as const,
            embedding: makeVector(0.01 * (index + 1)),
          }))
          .reverse(),
        model: "text-embedding-3-small",
        object: "list",
        usage: { prompt_tokens: 10, total_tokens: 10 },
      };
    });

    const service = new OpenAIEmbeddingService(
      { embeddings: { create } } satisfies EmbeddingsClient,
      {
        providerName: "azure",
        modelName: "text-embedding-3-small",
        requestModel: "zenote-embed-small",
        sendDimensions: true,
      }
    );

    const batchRes = await service.embed(Array.from({ length: 120 }, (_, i) => `chunk ${i}`));
    expect(create).toHaveBeenCalledTimes(2);
    expect(batchRes.vectors).toHaveLength(120);
    expect(batchRes.vectors[0]![0]).toBeCloseTo(0.01);
    expect(batchRes.vectors[1]![0]).toBeCloseTo(0.02);
    expect(batchRes.totalTokens).toBe(20);

    // SEND_DIMENSIONS=false omits `dimensions` field cleanly
    const noDimCreate = vi.fn(async (body: EmbeddingCreateParams): Promise<CreateEmbeddingResponse> => {
      expect("dimensions" in body).toBe(false);
      return {
        data: [{ index: 0, object: "embedding", embedding: makeVector(0.5) }],
        model: "text-embedding-ada-002",
        object: "list",
      } as CreateEmbeddingResponse;
    });
    const noDimService = new OpenAIEmbeddingService(
      { embeddings: { create: noDimCreate } },
      {
        providerName: "azure",
        modelName: "text-embedding-ada-002",
        requestModel: "legacy-ada",
        sendDimensions: false,
      }
    );
    const adaRes = await noDimService.embed(["single chunk"]);
    expect(adaRes.totalTokens).toBeNull();
    expect(adaRes.vectors[0]).toHaveLength(1536);

    // Rejects wrong dimension (e.g. 3072) and mismatched cardinality
    create.mockResolvedValueOnce({
      data: [{ index: 0, object: "embedding", embedding: makeVector(0.1, 3072) }],
      model: "text-embedding-3-large",
      object: "list",
      usage: { prompt_tokens: 2, total_tokens: 2 },
    });
    await expect(service.embed(["x"])).rejects.toThrow(/1536/);

    create.mockResolvedValueOnce({
      data: [{ index: 0, object: "embedding", embedding: makeVector(0.1) }],
      model: "text-embedding-3-small",
      object: "list",
      usage: { prompt_tokens: 2, total_tokens: 2 },
    });
    await expect(service.embed(["x", "y"])).rejects.toThrow(/2 input/);

    // Transient vs non-retryable error classification + secret scrubbing in error message
    for (const err of [
      new APIError(408, undefined, "timeout", undefined),
      new APIError(429, undefined, "rate limit", undefined),
      new APIError(503, undefined, "unavailable", undefined),
      new APIConnectionError({ message: "socket reset" }),
      new APIConnectionTimeoutError(),
    ]) {
      create.mockRejectedValueOnce(err);
      await expect(service.embed(["x"])).rejects.toBeInstanceOf(AIProviderUnavailableError);
    }

    for (const status of [400, 401, 403]) {
      create.mockRejectedValueOnce(
        new APIError(status, undefined, "api-key=leak-secret-xyz failed", undefined)
      );
      const thrown = await service.embed(["x"]).catch((e) => e);
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(AIProviderUnavailableError);
      expect(thrown.message).toContain("Azure OpenAI embeddings request failed");
      expect(thrown.message).not.toContain("leak-secret-xyz");
    }
  });
});

describe("Provider Registry, Secret Redaction & Worker Gates with Azure Embeddings", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.AI_PROVIDER;
    delete process.env.EMBEDDING_PROVIDER;
    delete process.env.OPENAI_API_KEY;
    delete process.env.AZURE_OPENAI_ENDPOINT;
    delete process.env.AZURE_OPENAI_API_KEY;
    delete process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT;
    delete process.env.AZURE_OPENAI_API_VERSION;
    delete process.env.AZURE_OPENAI_EMBEDDING_MODEL;
    delete process.env.AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("resolves both EMBEDDING_PROVIDER=openai and EMBEDDING_PROVIDER=azure from getEmbeddingService() and fails closed otherwise", () => {
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "sk-test-not-a-real-key";
    const direct = getEmbeddingService();
    expect(direct.providerName).toBe("openai");
    expect(direct.dimensions).toBe(1536);

    Object.assign(process.env, VALID_AZURE_ENV);
    const azure = getEmbeddingService();
    expect(azure.providerName).toBe("azure");
    expect(azure.dimensions).toBe(1536);

    process.env.EMBEDDING_PROVIDER = "unsupported";
    expect(() => getEmbeddingService()).toThrow(ServiceNotConfiguredError);
  });

  it("redacts Azure api-key headers, JSON fields, query strings, and configured secret literals from logs", () => {
    process.env.AZURE_OPENAI_API_KEY = "fake-azure-opaque-secret-9876543210";
    const redacted = redactSensitiveText(
      [
        "https://res.openai.azure.com/openai/deployments/d/embeddings?api-version=2024-06-01&api-key=secret-qp-1",
        'headers={"api-key":"fake-azure-header-2","Authorization":"Bearer tok123"}',
        "raw exception leaked fake-azure-opaque-secret-9876543210 and sk-proj-abc123456789 and AIzaSyAbCdEfGhIjKlMnOpQr",
      ].join(" | ")
    );

    expect(redacted).not.toContain("secret-qp-1");
    expect(redacted).not.toContain("fake-azure-header-2");
    expect(redacted).not.toContain("tok123");
    expect(redacted).not.toContain("fake-azure-opaque-secret-9876543210");
    expect(redacted).not.toContain("sk-proj-abc123456789");
    expect(redacted).not.toContain("AIzaSyAbCdEfGhIjKlMnOpQr");
  });

  it("accepts valid Azure embeddings in isolated embedding-only mode without requiring Gemini, and blocks broken Azure configs cleanly", async () => {
    const providerOk = validateProviderConfiguration({
      ...VALID_AZURE_ENV,
      AI_PROVIDER: "", // Intentionally disabled
    });
    expect(providerOk).toEqual({ ok: true, errors: [], warnings: [] });

    const strictWorkerOk = validateRuntimeConfiguration({
      role: "worker",
      strict: true,
      env: {
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://zenote:strongpw@ep-example.neon.tech/neondb?sslmode=require",
        NEXTAUTH_SECRET: "a94f3c8e21b04e679928d3a4b5c6e7f8901234567890abcd",
        UPSTASH_REDIS_REST_URL: "https://example-upstash.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "upstash-token-xyz",
        STORAGE_PROVIDER: "s3",
        STORAGE_ENDPOINT: "https://r2-account.r2.cloudflarestorage.com",
        STORAGE_BUCKET: "zenote-prod",
        STORAGE_ACCESS_KEY_ID: "r2-key",
        STORAGE_SECRET_ACCESS_KEY: "r2-secret",
        ...VALID_AZURE_ENV,
      },
    });
    expect(strictWorkerOk.ok).toBe(true);

    // Invalid Azure endpoint blocks worker boot before DB/Redis/API init
    const startProcessingWorker = vi.fn().mockResolvedValue(null);
    const startMaintenanceSchedulers = vi.fn();
    vi.doMock("@/lib/cloud/key-vault", () => ({
      hydrateEnvFromAzureKeyVault: vi.fn().mockResolvedValue({ attempted: false }),
    }));
    vi.doMock("@/lib/db", () => ({
      db: { $queryRaw: vi.fn(), $disconnect: vi.fn() },
    }));
    vi.doMock("@/lib/queue/worker", () => ({
      checkQueueHealth: vi.fn(),
      getWorkerInstanceId: () => "test-worker",
      isWorkerDraining: () => false,
      isWorkerRedisReady: () => false,
      startMaintenanceSchedulers,
      startProcessingWorker,
      stopProcessingWorker: vi.fn(),
    }));
    vi.doMock("@/lib/queue/logger", () => ({ logRuntimeEvent: vi.fn() }));

    Object.assign(process.env, {
      ...VALID_AZURE_ENV,
      AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com/openai/v1/",
    });

    const { runStandaloneWorker } = await import("@/workers/index");
    await expect(runStandaloneWorker()).rejects.toThrow(/invalid provider configuration/i);
    expect(startProcessingWorker).not.toHaveBeenCalled();
    expect(startMaintenanceSchedulers).not.toHaveBeenCalled();
  });
});
