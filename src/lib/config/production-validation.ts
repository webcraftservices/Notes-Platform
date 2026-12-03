/**
 * Fail-Closed Production & Cloud Runtime Configuration Validation (Stage B).
 *
 * Keeps local development and non-strict Docker Compose verification working
 * without requiring cloud-only secrets, while failing closed when strict
 * cloud production validation is enabled (`CLOUD_PRODUCTION_STRICT=true`,
 * `ZENOTE_DEPLOYMENT_TARGET=azure`, or explicit `{ strict: true }`).
 *
 * Security:
 *   - NEVER includes secret values, tokens, URLs with credentials, or raw
 *     environment variable contents in error/warning output.
 */

import { detectAzureIdentityMode } from "@/lib/cloud/azure-identity";
import {
  getAzureKeyVaultConfigStatus,
  parseAzureKeyVaultUri,
  parseKeyVaultSecretMapping,
} from "@/lib/cloud/key-vault";
import { resolveBullMqRedisConfig } from "@/lib/queue/connection";
import {
  compareDatabaseTargets,
  inspectPostgresUrl,
} from "../../../scripts/migration-connection.mjs";
import {
  isPlaceholderCredential,
  KNOWN_PLACEHOLDER_SECRETS,
} from "./credential-hygiene";
import { validateAzureEmbeddingConfiguration } from "@/lib/services/embedding-azure";

export type RuntimeServiceRole = "web" | "worker" | "migrator";

export const SUPPORTED_AI_PROVIDERS = ["gemini"] as const;
export const SUPPORTED_EMBEDDING_PROVIDERS = ["openai", "azure"] as const;
export const SUPPORTED_SPEECH_PROVIDERS = ["assemblyai", "openai"] as const;

export interface ProviderValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function validateBillingConfiguration(
  env: Record<string, string | undefined>,
  options: { strict?: boolean; role?: RuntimeServiceRole } = {}
): ProviderValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const strict = options.strict ?? false;
  const role = options.role ?? "web";

  // Stripe fail-closed invariant (legacy compatibility)
  if (env.STRIPE_SECRET_KEY?.trim() && !env.STRIPE_WEBHOOK_SECRET?.trim()) {
    errors.push("STRIPE_WEBHOOK_SECRET must be set whenever STRIPE_SECRET_KEY is configured.");
  }

  const keyId = env.RAZORPAY_KEY_ID?.trim() ?? "";
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim() ?? "";
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET?.trim() ?? "";
  const billingTestMode = env.ZENOTE_BILLING_TEST_MODE?.trim().toLowerCase() === "true";
  const allowTestInStrict =
    env.RAZORPAY_ALLOW_TEST_MODE_IN_STRICT?.trim().toLowerCase() === "true";

  if (Boolean(keyId) !== Boolean(keySecret)) {
    errors.push("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must either both be set or both omitted.");
  }

  if (keyId && isPlaceholderCredential(keyId)) {
    errors.push("RAZORPAY_KEY_ID contains a placeholder value and must be replaced.");
  }
  if (keySecret && isPlaceholderCredential(keySecret)) {
    errors.push("RAZORPAY_KEY_SECRET contains a placeholder value and must be replaced.");
  }
  if (webhookSecret && isPlaceholderCredential(webhookSecret)) {
    errors.push("RAZORPAY_WEBHOOK_SECRET contains a placeholder value and must be replaced.");
  }

  if (keyId && !keyId.startsWith("rzp_test_") && !keyId.startsWith("rzp_live_")) {
    errors.push("RAZORPAY_KEY_ID must begin with rzp_test_ or rzp_live_.");
  }

  if (billingTestMode && keyId && !keyId.startsWith("rzp_test_")) {
    errors.push(
      "ZENOTE_BILLING_TEST_MODE=true forbids non-test Razorpay credentials; use an rzp_test_ key ID."
    );
  }

  if (keyId && keySecret && role === "web") {
    if (!webhookSecret) {
      if (strict) {
        errors.push(
          "RAZORPAY_WEBHOOK_SECRET is required on zenote-web when Razorpay credentials are configured."
        );
      } else {
        warnings.push("RAZORPAY_WEBHOOK_SECRET is not set; incoming webhooks will fail verification.");
      }
    }

    const planVars = [
      "RAZORPAY_PLAN_ID_PLUS_MONTHLY",
      "RAZORPAY_PLAN_ID_PLUS_ANNUAL",
      "RAZORPAY_PLAN_ID_PRO_MONTHLY",
      "RAZORPAY_PLAN_ID_PRO_ANNUAL",
    ] as const;
    const missingPlanVars = planVars.filter((k) => !env[k]?.trim());
    if (missingPlanVars.length > 0) {
      warnings.push(
        `Missing Razorpay subscription plan IDs (${missingPlanVars.join(", ")}); subscription checkouts will be unavailable.`
      );
    }

    if (strict && keyId.startsWith("rzp_test_")) {
      if (!billingTestMode && !allowTestInStrict) {
        errors.push(
          "RAZORPAY_KEY_ID is configured for Razorpay Test Mode in strict production without ZENOTE_BILLING_TEST_MODE=true or RAZORPAY_ALLOW_TEST_MODE_IN_STRICT=true."
        );
      } else {
        warnings.push("Razorpay billing is running in explicit TEST MODE (no live charges).");
      }
    }
  }

  if (
    env.ZENOTE_BILLING_REFUNDS_ENABLED !== undefined &&
    env.ZENOTE_BILLING_REFUNDS_ENABLED.trim() !== "" &&
    env.ZENOTE_BILLING_REFUNDS_ENABLED.trim().toLowerCase() !== "false"
  ) {
    warnings.push(
      "ZENOTE_BILLING_REFUNDS_ENABLED env override is ignored: refunds remain source-locked disabled under current billing policy."
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export interface RuntimeValidationOptions {
  role?: RuntimeServiceRole;
  strict?: boolean;
  env?: Record<string, string | undefined>;
}

export interface RuntimeValidationResult {
  ok: boolean;
  role: RuntimeServiceRole;
  strict: boolean;
  errors: string[];
  warnings: string[];
}

function validateGeminiAuthConfiguration(
  env: Record<string, string | undefined>,
  errors: string[]
): void {
  const authMode = env.GEMINI_AUTH_MODE?.trim() || "auto";
  const rawApiKey = env.GOOGLE_AI_API_KEY?.trim() ?? "";
  const hasUsableApiKey = Boolean(rawApiKey && !isPlaceholderCredential(rawApiKey));
  const hasProject = Boolean(
    env.GOOGLE_CLOUD_PROJECT?.trim() ||
      env.GCP_PROJECT_ID?.trim() ||
      env.GOOGLE_VERTEX_PROJECT?.trim()
  );
  const hasWifVars = Boolean(hasProject && env.GOOGLE_WIF_AUDIENCE?.trim());
  const hasMi = detectAzureIdentityMode(env) !== "unconfigured";
  const vertexFlag = env.GOOGLE_GENAI_USE_VERTEXAI === "true";

  if (authMode === "api_key") {
    if (!hasUsableApiKey) {
      errors.push("GEMINI_AUTH_MODE=api_key requires a valid, non-placeholder GOOGLE_AI_API_KEY.");
    }
  } else if (authMode === "vertex_wif") {
    if (!hasWifVars) {
      errors.push("Gemini Vertex WIF mode requires GOOGLE_CLOUD_PROJECT and GOOGLE_WIF_AUDIENCE.");
    }
    if (!hasMi) {
      errors.push(
        "Gemini Vertex WIF mode requires Azure Managed Identity (IDENTITY_ENDPOINT + IDENTITY_HEADER or AZURE_IMDS_ENABLED=true)."
      );
    }
  } else if (authMode === "vertex_adc") {
    if (!hasProject) {
      errors.push("Gemini Vertex ADC mode requires GOOGLE_CLOUD_PROJECT.");
    }
  } else if (authMode === "auto") {
    if (hasWifVars && hasMi) {
      // Hybrid/WIF auto mode resolves to vertex_wif cleanly
    } else if (vertexFlag) {
      if (!hasProject) {
        errors.push("Gemini Vertex ADC mode requires GOOGLE_CLOUD_PROJECT.");
      }
    } else if (!hasUsableApiKey) {
      if (hasWifVars && !hasMi) {
        errors.push(
          "Gemini Vertex WIF mode requires Azure Managed Identity (IDENTITY_ENDPOINT + IDENTITY_HEADER or AZURE_IMDS_ENABLED=true) or GOOGLE_AI_API_KEY fallback."
        );
      } else {
        errors.push(
          "AI_PROVIDER=gemini requires a valid non-placeholder GOOGLE_AI_API_KEY or Vertex AI WIF configuration."
        );
      }
    }
  } else {
    errors.push(
      `GEMINI_AUTH_MODE must be one of "auto", "api_key", "vertex_wif", or "vertex_adc".`
    );
  }
}

/**
 * Validates configured AI, embedding, and speech providers structurally without
 * making network calls or disclosing credential values.
 * Unset provider variables are permitted (e.g. Docker Compose offline CI); any
 * explicitly configured provider must map to a concrete implementation and
 * supply non-placeholder credentials.
 */
export function validateProviderConfiguration(
  env: Record<string, string | undefined> = process.env
): ProviderValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const aiProvider = env.AI_PROVIDER?.trim();
  if (aiProvider) {
    if (aiProvider !== "gemini") {
      errors.push(
        `AI_PROVIDER="${aiProvider}" has no concrete AIService implementation yet (supported: ${SUPPORTED_AI_PROVIDERS.join(", ")}).`
      );
    } else {
      validateGeminiAuthConfiguration(env, errors);
    }
  }

  const embeddingProvider = env.EMBEDDING_PROVIDER?.trim();
  if (embeddingProvider) {
    if (embeddingProvider === "openai") {
      const openAiKey = env.OPENAI_API_KEY?.trim() ?? "";
      if (!openAiKey || isPlaceholderCredential(openAiKey)) {
        errors.push(
          'EMBEDDING_PROVIDER="openai" requires a valid, non-placeholder OPENAI_API_KEY.'
        );
      }
    } else if (embeddingProvider === "azure") {
      const azureCheck = validateAzureEmbeddingConfiguration(env);
      if (!azureCheck.ok) {
        errors.push(...azureCheck.errors);
      }
    } else {
      errors.push(
        `EMBEDDING_PROVIDER="${embeddingProvider}" has no concrete EmbeddingService implementation yet (supported: ${SUPPORTED_EMBEDDING_PROVIDERS.join(", ")}).`
      );
    }
  }

  const speechProvider = env.SPEECH_PROVIDER?.trim();
  if (speechProvider) {
    if (speechProvider === "assemblyai") {
      const aaiKey = env.ASSEMBLYAI_API_KEY?.trim() ?? "";
      if (!aaiKey || isPlaceholderCredential(aaiKey)) {
        errors.push(
          'SPEECH_PROVIDER="assemblyai" requires a valid, non-placeholder ASSEMBLYAI_API_KEY.'
        );
      }
    } else if (speechProvider === "openai") {
      const openAiKey = env.OPENAI_API_KEY?.trim() ?? "";
      if (!openAiKey || isPlaceholderCredential(openAiKey)) {
        errors.push(
          'SPEECH_PROVIDER="openai" requires a valid, non-placeholder OPENAI_API_KEY.'
        );
      }
    } else {
      errors.push(
        `SPEECH_PROVIDER="${speechProvider}" is unsupported (supported: ${SUPPORTED_SPEECH_PROVIDERS.join(", ")}).`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

function isLocalhostHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "0.0.0.0"
  );
}

function validateUrlString(
  rawUrl: string | undefined,
  allowedProtocols: string[]
): { valid: boolean; parsed?: URL } {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return { valid: false };
  try {
    const parsed = new URL(trimmed);
    if (!allowedProtocols.includes(parsed.protocol)) {
      return { valid: false };
    }
    return { valid: true, parsed };
  } catch {
    return { valid: false };
  }
}

export function isStrictCloudProduction(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    env.CLOUD_PRODUCTION_STRICT === "true" ||
    env.ZENOTE_DEPLOYMENT_TARGET === "azure" ||
    env.ZENOTE_DEPLOYMENT_TARGET === "cloud"
  );
}

/**
 * Validates environment configuration for the specified service role without
 * ever emitting secret values or credential substrings.
 */
export function validateRuntimeConfiguration(
  options: RuntimeValidationOptions = {}
): RuntimeValidationResult {
  const env = options.env ?? process.env;
  const role: RuntimeServiceRole = options.role ?? "web";
  const strict = options.strict ?? isStrictCloudProduction(env);
  const errors: string[] = [];
  const warnings: string[] = [];

  const isProdNode = env.NODE_ENV === "production";

  if (!isProdNode && !strict) {
    return { ok: true, role, strict: false, errors, warnings };
  }

  // Non-strict production baseline (matches /api/health baseline and local Docker Compose)
  if (role === "web" && !env.NEXTAUTH_SECRET?.trim()) {
    errors.push("NEXTAUTH_SECRET is missing in production.");
  }

  if (!strict) {
    if (role === "worker") {
      const providerCheck = validateProviderConfiguration(env);
      errors.push(...providerCheck.errors);
      warnings.push(...providerCheck.warnings);
    }
    const billingCheck = validateBillingConfiguration(env, { strict: false, role });
    errors.push(...billingCheck.errors);
    warnings.push(...billingCheck.warnings);
    return {
      ok: errors.length === 0,
      role,
      strict: false,
      errors,
      warnings,
    };
  }

  // ---- Strict Cloud Production Invariants ----
  const dbCheck = validateUrlString(env.DATABASE_URL, ["postgres:", "postgresql:"]);
  if (!dbCheck.valid || !dbCheck.parsed) {
    errors.push("DATABASE_URL must be a valid postgres:// or postgresql:// connection string.");
  } else {
    if (isLocalhostHost(dbCheck.parsed.hostname)) {
      errors.push("DATABASE_URL must not target localhost/loopback in strict cloud production.");
    }
    const sslMode = dbCheck.parsed.searchParams.get("sslmode");
    if (!sslMode || sslMode === "disable" || sslMode === "allow") {
      warnings.push("DATABASE_URL does not enforce sslmode=require or verify-full.");
    }
  }

  // Optional DIRECT_URL (never required by web/worker runtimes; validated when configured)
  const rawDirectUrl = env.DIRECT_URL?.trim() || env.DIRECT_DATABASE_URL?.trim() || "";
  const directKeyName = env.DIRECT_URL?.trim()
    ? "DIRECT_URL"
    : env.DIRECT_DATABASE_URL?.trim()
      ? "DIRECT_DATABASE_URL"
      : "DIRECT_URL";
  if (rawDirectUrl) {
    const directMeta = inspectPostgresUrl(rawDirectUrl);
    if (!directMeta.valid) {
      errors.push(`${directKeyName} must be a valid postgres:// or postgresql:// connection string.`);
    } else {
      if (directMeta.isLocalhost) {
        errors.push(`${directKeyName} must not target localhost/loopback in strict cloud production.`);
      }
      if (directMeta.isPooled) {
        errors.push(
          `${directKeyName} must use a direct non-pooled PostgreSQL endpoint (${directMeta.maskedHost} is pooled).`
        );
      }
      if (dbCheck.valid) {
        const comparison = compareDatabaseTargets(env.DATABASE_URL, rawDirectUrl);
        if (!comparison.sameTarget) {
          errors.push(
            `${directKeyName} must point to the exact same host/database target as DATABASE_URL (${comparison.reasons.join(" ")}).`
          );
        }
      }
      if (!directMeta.sslMode || directMeta.sslMode === "disable" || directMeta.sslMode === "allow") {
        warnings.push(`${directKeyName} does not enforce sslmode=require or verify-full.`);
      }
    }
  }

  // Key Vault format check when configured
  if (env.AZURE_KEY_VAULT_URI?.trim()) {
    if (!parseAzureKeyVaultUri(env.AZURE_KEY_VAULT_URI)) {
      errors.push("AZURE_KEY_VAULT_URI must use https:// and be a valid vault URI.");
    } else if (getAzureKeyVaultConfigStatus(env) === "misconfigured") {
      errors.push(
        "AZURE_KEY_VAULT_URI is configured, but Azure Managed Identity / IMDS credentials are unavailable for Key Vault access."
      );
    }
    if (env.AZURE_KEY_VAULT_SECRET_MAP?.trim()) {
      try {
        parseKeyVaultSecretMapping(env.AZURE_KEY_VAULT_SECRET_MAP);
      } catch {
        errors.push("AZURE_KEY_VAULT_SECRET_MAP contains an invalid mapping specification.");
      }
    }
  } else if (env.AZURE_KEY_VAULT_SECRET_MAP?.trim()) {
    errors.push("AZURE_KEY_VAULT_SECRET_MAP requires AZURE_KEY_VAULT_URI to be set.");
  }

  if (role === "migrator") {
    const runtimeMeta = dbCheck.valid ? inspectPostgresUrl(env.DATABASE_URL) : null;
    if (!rawDirectUrl && runtimeMeta?.isPooled) {
      errors.push(
        `Migrator role requires a direct non-pooled PostgreSQL connection (set DIRECT_URL or pass a direct DATABASE_URL instead of pooled ${runtimeMeta.maskedHost}).`
      );
    }
    return {
      ok: errors.length === 0,
      role,
      strict: true,
      errors,
      warnings,
    };
  }

  // Auth secret strength for web + worker
  const nextAuthSecret = env.NEXTAUTH_SECRET?.trim() ?? "";
  if (nextAuthSecret.length < 32 || KNOWN_PLACEHOLDER_SECRETS.has(nextAuthSecret)) {
    errors.push(
      "NEXTAUTH_SECRET must be a non-placeholder secret with at least 32 characters."
    );
  }

  if (role === "web") {
    const nextAuthUrl = validateUrlString(env.NEXTAUTH_URL, ["https:"]);
    if (!nextAuthUrl.valid || !nextAuthUrl.parsed || isLocalhostHost(nextAuthUrl.parsed.hostname)) {
      errors.push("NEXTAUTH_URL must be an https:// public origin (non-localhost) in cloud web deployment.");
    }

    if (env.BULLMQ_DEDICATED_WORKER !== "true") {
      errors.push("BULLMQ_DEDICATED_WORKER must be \"true\" on zenote-web in cloud multi-container topology.");
    }
    if (env.BULLMQ_EMBEDDED_WORKER !== "false") {
      errors.push("BULLMQ_EMBEDDED_WORKER must be \"false\" on zenote-web in cloud multi-container topology.");
    }
    if (env.BULLMQ_EMBEDDED_MAINTENANCE === "true") {
      errors.push("BULLMQ_EMBEDDED_MAINTENANCE must not be \"true\" on zenote-web.");
    }
  }

  // Distributed storage invariant: local filesystem cannot be shared across containers in cloud
  const storageProvider = env.STORAGE_PROVIDER?.trim();
  if (storageProvider !== "s3") {
    errors.push("STORAGE_PROVIDER must be \"s3\" (Cloudflare R2 / S3) in strict cloud production.");
  } else {
    if (
      !env.STORAGE_BUCKET?.trim() ||
      !env.STORAGE_ACCESS_KEY_ID?.trim() ||
      !env.STORAGE_SECRET_ACCESS_KEY?.trim()
    ) {
      errors.push(
        "STORAGE_PROVIDER=\"s3\" requires STORAGE_BUCKET, STORAGE_ACCESS_KEY_ID, and STORAGE_SECRET_ACCESS_KEY."
      );
    }
    if (env.STORAGE_ENDPOINT?.trim()) {
      const ep = validateUrlString(env.STORAGE_ENDPOINT, ["https:"]);
      if (!ep.valid) {
        errors.push("STORAGE_ENDPOINT must use https:// in strict cloud production.");
      }
    }
  }

  // Durable Redis / BullMQ check
  const redisCfg = resolveBullMqRedisConfig(env as NodeJS.ProcessEnv);
  if (!redisCfg) {
    errors.push(
      "Durable BullMQ Redis configuration is required (BULLMQ_REDIS_URL, REDIS_URL, or UPSTASH_REDIS_REST_*)."
    );
  } else if (!redisCfg.tls && !env.REDIS_ALLOW_INSECURE_CLOUD) {
    warnings.push("BullMQ Redis connection is not using rediss:// TLS encryption.");
  }

  // AI, embedding & speech provider consistency check
  const providerCheck = validateProviderConfiguration(env);
  errors.push(...providerCheck.errors);
  warnings.push(...providerCheck.warnings);

  // Billing gateway & Razorpay test/live mode consistency invariants
  const billingCheck = validateBillingConfiguration(env, { strict: true, role });
  errors.push(...billingCheck.errors);
  warnings.push(...billingCheck.warnings);

  // Google OAuth pair completeness
  if (Boolean(env.GOOGLE_CLIENT_ID?.trim()) !== Boolean(env.GOOGLE_CLIENT_SECRET?.trim())) {
    errors.push("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must either both be set or both omitted.");
  }

  if (
    Boolean(env.GOOGLE_DRIVE_CLIENT_ID?.trim()) !==
    Boolean(env.GOOGLE_DRIVE_CLIENT_SECRET?.trim())
  ) {
    errors.push(
      "GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET must either both be set or both omitted."
    );
  }

  return {
    ok: errors.length === 0,
    role,
    strict: true,
    errors,
    warnings,
  };
}
