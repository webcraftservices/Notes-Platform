import { EMBEDDING_DIMENSIONS, ServiceNotConfiguredError, type EmbeddingService } from "./interfaces";
import { createOpenAIEmbeddingService } from "./embedding-openai";
import { createAzureOpenAIEmbeddingService } from "./embedding-azure";

export { EMBEDDING_DIMENSIONS };

/**
 * MaterialChunk.embedding is a pgvector `vector(1536)` column (see
 * prisma/schema.prisma), migrated in Phase 1 before any embedding
 * provider was chosen. This constant is the single source of truth for
 * that number — code that builds or validates embeddings should import
 * it rather than hardcoding 1536 a second time.
 *
 * IMPORTANT: any concrete EmbeddingService added later MUST produce
 * exactly this many dimensions per vector (e.g. OpenAI's
 * text-embedding-3-small at its default size, or text-embedding-3-large
 * explicitly truncated to 1536 via its `dimensions` request param). A
 * provider that produces a different size is NOT a registry-level swap —
 * it requires a deliberate schema migration (change the column's vector
 * dimension and re-embed every existing MaterialChunk). See
 * docs/ai-setup.md.
 */

/**
 * EMBEDDING_PROVIDER selects the backend explicitly ("openai" | "azure").
 * Supports direct OpenAI (`embedding-openai.ts`) and Azure OpenAI
 * (`embedding-azure.ts`) behind the single `EmbeddingService` interface.
 *
 * IMPORTANT — embedding dimension is fixed at 1536 (`MaterialChunk.embedding`
 * and `NoteChunk.embedding` are PostgreSQL `vector(1536)` columns). Any configured
 * OpenAI or Azure OpenAI deployment MUST produce 1536-dimensional vectors
 * (e.g. `text-embedding-3-small`). See docs/ai-setup.md.
 */
export function getEmbeddingService(): EmbeddingService {
  const provider = process.env.EMBEDDING_PROVIDER?.trim();

  if (provider === "openai") {
    return createOpenAIEmbeddingService();
  }

  if (provider === "azure") {
    return createAzureOpenAIEmbeddingService();
  }

  throw new ServiceNotConfiguredError("EmbeddingService", [
    provider
      ? `no concrete EmbeddingService implementation exists yet for EMBEDDING_PROVIDER="${provider}"`
      : 'EMBEDDING_PROVIDER ("openai" or "azure")',
    'OPENAI_API_KEY (when EMBEDDING_PROVIDER="openai") or AZURE_OPENAI_* vars (when EMBEDDING_PROVIDER="azure") — see docs/ai-setup.md',
  ]);
}
