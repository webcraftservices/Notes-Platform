import { AzureOpenAI } from "openai";
import { ServiceNotConfiguredError } from "./interfaces";
import {
  OpenAIEmbeddingService,
  OPENAI_EMBEDDING_MAX_RETRIES,
  OPENAI_EMBEDDING_TIMEOUT_MS,
} from "./embedding-openai";
import { isPlaceholderCredential } from "@/lib/config/credential-hygiene";

export interface ResolvedAzureEmbeddingConfig {
  endpoint: string;
  apiKey: string;
  deployment: string;
  apiVersion: string;
  modelName: string;
  sendDimensions: boolean;
}

const VALID_API_VERSION_RE = /^[A-Za-z0-9.-]{4,32}$/;
const TEMPLATE_ANGLE_BRACKET_RE = /<[^>\s]{2,}>/;

function isUnsafeOrPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
    const parts = lower.split(".").map(Number);
    const [a, b] = parts;
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b !== undefined && b >= 16 && b <= 31)
    ) {
      return true;
    }
    return true; // Reject raw IPv4 literals for Azure TLS certificate validation
  }
  if (lower.includes(":")) {
    return true; // Reject raw IPv6 literals
  }
  return false;
}

/**
 * Validates and normalizes `AZURE_OPENAI_ENDPOINT` fail-closed.
 * Accepts base Azure resource endpoints (`https://<resource>.openai.azure.com/`
 * or `https://<resource>.cognitiveservices.azure.com/`), trims trailing slashes
 * and an accidental `/openai` suffix, while rejecting full deployment target URLs,
 * `/openai/v1` endpoints, `/models` inference endpoints, query strings, and unsafe hosts.
 */
export function normalizeAndValidateAzureEndpoint(rawEndpoint: string | undefined): string {
  const trimmed = rawEndpoint?.trim();
  if (!trimmed) {
    throw new Error('AZURE_OPENAI_ENDPOINT is required when EMBEDDING_PROVIDER="azure".');
  }
  if (isPlaceholderCredential(trimmed) || TEMPLATE_ANGLE_BRACKET_RE.test(trimmed)) {
    throw new Error("AZURE_OPENAI_ENDPOINT must be set to a real Azure resource URL, not a placeholder.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("AZURE_OPENAI_ENDPOINT must be a valid https:// Azure OpenAI resource endpoint URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("AZURE_OPENAI_ENDPOINT must use https://.");
  }
  if (isPlaceholderCredential(parsed.hostname)) {
    throw new Error("AZURE_OPENAI_ENDPOINT hostname must be a real Azure resource name, not a placeholder.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AZURE_OPENAI_ENDPOINT must not include embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "AZURE_OPENAI_ENDPOINT must be a base resource URL without query parameters (?api-version=...) or hash fragments."
    );
  }
  if (isUnsafeOrPrivateHost(parsed.hostname)) {
    throw new Error("AZURE_OPENAI_ENDPOINT must target a valid public Azure OpenAI hostname (localhost/private IPs rejected).");
  }

  const lowerHost = parsed.hostname.toLowerCase();
  if (lowerHost.endsWith(".inference.ai.azure.com")) {
    throw new Error(
      "AZURE_OPENAI_ENDPOINT points to an Azure AI serverless inference host (.inference.ai.azure.com), which is incompatible with AzureOpenAI deployment routing; provide your Azure OpenAI / Cognitive Services resource endpoint."
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (normalizedPath && normalizedPath !== "/openai") {
    throw new Error(
      "AZURE_OPENAI_ENDPOINT must be the base resource origin (e.g. https://<resource>.openai.azure.com/), not a /deployments, /openai/v1, or /models target path."
    );
  }

  return parsed.origin;
}

/**
 * Resolves and structurally validates all Azure OpenAI embedding settings without
 * exposing secrets or performing network calls.
 */
export function resolveAzureEmbeddingConfig(
  env: Record<string, string | undefined> = process.env
): ResolvedAzureEmbeddingConfig {
  const endpoint = normalizeAndValidateAzureEndpoint(env.AZURE_OPENAI_ENDPOINT);

  const apiKey = env.AZURE_OPENAI_API_KEY?.trim();
  if (!apiKey || isPlaceholderCredential(apiKey) || TEMPLATE_ANGLE_BRACKET_RE.test(apiKey)) {
    throw new Error("AZURE_OPENAI_API_KEY must be set to a valid, non-placeholder Azure OpenAI API key.");
  }

  const deployment = env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT?.trim();
  if (
    !deployment ||
    isPlaceholderCredential(deployment) ||
    TEMPLATE_ANGLE_BRACKET_RE.test(deployment) ||
    /[/?#\s]/.test(deployment)
  ) {
    throw new Error(
      "AZURE_OPENAI_EMBEDDING_DEPLOYMENT must be set to a valid non-placeholder Azure deployment name."
    );
  }

  const apiVersion = env.AZURE_OPENAI_API_VERSION?.trim();
  if (
    !apiVersion ||
    isPlaceholderCredential(apiVersion) ||
    TEMPLATE_ANGLE_BRACKET_RE.test(apiVersion) ||
    !VALID_API_VERSION_RE.test(apiVersion)
  ) {
    throw new Error(
      'AZURE_OPENAI_API_VERSION must be set explicitly (e.g. "2024-06-01" or "2024-10-21").'
    );
  }

  const rawModel = env.AZURE_OPENAI_EMBEDDING_MODEL?.trim();
  if (rawModel && (isPlaceholderCredential(rawModel) || TEMPLATE_ANGLE_BRACKET_RE.test(rawModel))) {
    throw new Error("AZURE_OPENAI_EMBEDDING_MODEL must not be a placeholder value.");
  }
  const normalizedModelLower = rawModel?.toLowerCase();

  const rawSendDims = env.AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS?.trim().toLowerCase();
  if (rawSendDims && rawSendDims !== "true" && rawSendDims !== "false") {
    throw new Error('AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS must be "true" or "false" when set.');
  }

  let sendDimensions: boolean;
  if (normalizedModelLower === "text-embedding-ada-002") {
    if (rawSendDims === "true") {
      throw new Error(
        'AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS="true" is incompatible with AZURE_OPENAI_EMBEDDING_MODEL="text-embedding-ada-002".'
      );
    }
    sendDimensions = false;
  } else {
    sendDimensions = rawSendDims ? rawSendDims === "true" : true;
    if (normalizedModelLower === "text-embedding-3-large" && !sendDimensions) {
      throw new Error(
        'AZURE_OPENAI_EMBEDDING_MODEL="text-embedding-3-large" requires sending dimensions=1536 (do not set AZURE_OPENAI_EMBEDDING_SEND_DIMENSIONS="false").'
      );
    }
  }

  // Keep telemetry distinct from deployment name when explicit model is provided;
  // otherwise record deployment-scoped identity without fabricating an unverified model name.
  const modelName = rawModel || `azure-deployment:${deployment}`;

  return {
    endpoint,
    apiKey,
    deployment,
    apiVersion,
    modelName,
    sendDimensions,
  };
}

/**
 * Validates Azure embedding environment configuration and returns sanitized errors
 * for fail-closed worker/runtime validation without constructing HTTP clients.
 */
export function validateAzureEmbeddingConfiguration(
  env: Record<string, string | undefined> = process.env
): { ok: boolean; errors: string[] } {
  try {
    resolveAzureEmbeddingConfig(env);
    return { ok: true, errors: [] };
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}

export function createAzureOpenAIEmbeddingService(
  env: Record<string, string | undefined> = process.env
): OpenAIEmbeddingService {
  let config: ResolvedAzureEmbeddingConfig;
  try {
    config = resolveAzureEmbeddingConfig(env);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ServiceNotConfiguredError("Azure OpenAI EmbeddingService", [
      detail,
      "AZURE_OPENAI_ENDPOINT",
      "AZURE_OPENAI_API_KEY",
      "AZURE_OPENAI_EMBEDDING_DEPLOYMENT",
      "AZURE_OPENAI_API_VERSION",
    ]);
  }

  const client = new AzureOpenAI({
    endpoint: config.endpoint,
    apiKey: config.apiKey,
    apiVersion: config.apiVersion,
    deployment: config.deployment,
    timeout: OPENAI_EMBEDDING_TIMEOUT_MS,
    maxRetries: OPENAI_EMBEDDING_MAX_RETRIES,
  });

  return new OpenAIEmbeddingService(client, {
    providerName: "azure",
    modelName: config.modelName,
    requestModel: config.deployment,
    sendDimensions: config.sendDimensions,
  });
}
