/**
 * Provider-agnostic service interfaces (spec §64, §106).
 *
 * Nothing in the app should import Anthropic/OpenAI/Google SDKs directly
 * outside of the concrete implementation files in this folder. Route
 * handlers, workers, and components depend on these interfaces only, so
 * swapping providers later never touches call sites.
 *
 * Implementations are added phase-by-phase:
 *   - SpeechService            -> Phase 4 (transcription)
 *   - VisionService            -> Phase 4/5 (image + OCR understanding)
 *   - DocumentProcessingService-> Phase 3/4 (PDF/DOCX/PPTX text extraction)
 *   - EmbeddingService         -> Phase 5 (RAG)
 *   - AIService                -> Phase 5 (chat, note generation, study tools)
 *
 * Each is registered in `src/lib/services/registry.ts` behind an env-driven
 * switch, so a missing API key produces a clear configuration error instead
 * of a silently fake response (spec §92).
 */

export interface TranscriptSegmentResult {
  startSeconds: number;
  endSeconds: number;
  text: string;
  speakerLabel?: string;
}

export interface SpeechService {
  /**
   * Takes raw audio bytes (the orchestrator resolves these from whichever
   * StorageService backend is active — local disk or S3 — so providers
   * themselves never touch storage) and returns real, provider-produced
   * segments. Speaker labels are populated only by providers that actually
   * diarize (see speech-assemblyai.ts); providers that don't (see
   * speech-openai.ts) leave `speakerLabel` undefined rather than guessing.
   */
  transcribe(input: {
    audioBuffer: Buffer;
    mimeType: string;
    languageHint?: string;
  }): Promise<{ segments: TranscriptSegmentResult[]; language: string }>;
}

export interface VisionService {
  analyzeImage(input: { imageStorageKey: string }): Promise<{
    extractedText: string;
    description: string;
  }>;
}

export type PageExtractionMethod =
  | "native"
  | "ocr"
  | "hybrid"
  | "exceljs"
  | "csv-parse"
  | "pptx-xml"
  | "failed"
  | "empty";

export interface ExtractedDocumentPage {
  pageNumber: number;
  text: string;
  method?: PageExtractionMethod;
  ocrUsed?: boolean;
  confidence?: number;
  label?: string;
}

export interface ExtractionMetadataSummary {
  extractionMethod: string;
  ocrUsed: boolean;
  ocrPageCount?: number;
  averageOcrConfidence?: number;
  partialSuccess?: boolean;
  warnings?: string[];
  sheetNames?: string[];
  nativeWordCount?: number;
  ocrWordCount?: number;
  status?: "succeeded" | "succeeded_with_warnings" | "partial_success";
}

export interface DocumentProcessingService {
  extractText(input: {
    storageKey: string;
    mimeType: string;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    pages?: ExtractedDocumentPage[];
    extractionMeta?: ExtractionMetadataSummary;
  }>;
}

export const EMBEDDING_DIMENSIONS = 1536;

export interface EmbeddingResult {
  vectors: number[][];
  /**
   * Total tokens billed for this embedding request, when the provider
   * reports it. `null` when unavailable — never a fabricated number
   * (spec §92 / CLAUDE.md's "never fake a feature" rule). Phase 5 Task 6
   * consumes this to record real AI usage (see lib/ai-usage.ts); it isn't
   * used for anything else.
   */
  totalTokens: number | null;
}

export interface EmbeddingService {
  embed(texts: string[]): Promise<EmbeddingResult>;
  dimensions: number;
  /** Short identifiers used only for AI usage accounting (spec §61 / Phase 5 Task 6) — e.g. "openai" / "text-embedding-3-small". Never used for branching logic. */
  readonly providerName: string;
  readonly modelName: string;
}

export interface AIChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface NoteGenerationSourceUnitInfo {
  unitType: "page" | "slide";
  availableUnits: number[];
}

export type GenerateNotesInput =
  | {
      sourceText: string;
      sourceType: "transcript" | "document";
      /** @deprecated legacy alias; ignored when sourceText is provided */
      transcriptText?: string;
      templateKind?: "lecture" | "meeting" | "study_guide";
      sourceUnits?: NoteGenerationSourceUnitInfo;
    }
  | {
      /** @deprecated pass sourceText and sourceType instead */
      transcriptText: string;
      sourceText?: string;
      sourceType?: "transcript";
      templateKind?: "lecture" | "meeting" | "study_guide";
      sourceUnits?: NoteGenerationSourceUnitInfo;
    };

export interface GenerateNotesResult {
  blocks: {
    kind: string;
    heading?: string;
    content: string;
    sourcePages?: number[];
    sourceQuote?: string;
  }[];
  tokensInput?: number;
  tokensOutput?: number;
}

export interface AIService {
  chat(input: {
    messages: AIChatMessage[];
    context?: string; // retrieved chunks, pre-formatted
    stream?: boolean;
  }): Promise<{ content: string; tokensInput: number; tokensOutput: number }>;

  generateNotes(input: GenerateNotesInput): Promise<GenerateNotesResult>;

  /** Short identifiers used only for AI usage accounting (spec §61 / Phase 5 Task 6) — e.g. "gemini" / "gemini-2.5-flash-lite". Never used for branching logic. */
  readonly providerName: string;
  readonly modelName: string;
}

/** Thrown when a provider is selected but its required env vars are absent. */
export class ServiceNotConfiguredError extends Error {
  constructor(serviceName: string, missingEnvVars: string[]) {
    super(
      `${serviceName} is not configured. Set the following environment variable(s): ${missingEnvVars.join(
        ", "
      )}. See docs/ai-setup.md for activation steps.`
    );
    this.name = "ServiceNotConfiguredError";
  }
}

/**
 * Thrown by an AIService implementation when the request itself was fine
 * (the service IS configured — see ServiceNotConfiguredError above) but the
 * provider was unreachable or unavailable at the network/infrastructure
 * level: a connection failure, a request timeout, or an upstream 429/5xx
 * from the provider (Phase 9.1, spec §17). Distinct from an ApiError the
 * provider returns for a genuinely bad request (e.g. 400) — those indicate
 * a bug in how we're calling the API, not a transient outage, so they are
 * NOT wrapped in this class and are treated as unexpected/internal errors
 * instead. Route handlers should map this specifically to a 503 with a
 * generic "try again" message — never the raw provider exception (spec
 * §16-17) — while leaving every other error type's status unchanged.
 */
export class AIProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AIProviderUnavailableError";
  }
}

/**
 * Thrown by an AIService implementation when generation fails due to model response
 * truncation (e.g. MAX_TOKENS), content safety blocks, recitation checks, or
 * malformed/invalid structured note output. Preserves reported token usage and
 * finish reason so failed attempts can still be accounted for without persisting
 * corrupted note structures.
 */
export class AIGenerationFailedError extends Error {
  readonly tokensInput?: number;
  readonly tokensOutput?: number;
  readonly finishReason?: string;
  readonly isTruncated?: boolean;

  constructor(
    message: string,
    options?: {
      tokensInput?: number;
      tokensOutput?: number;
      finishReason?: string;
      isTruncated?: boolean;
    }
  ) {
    super(message);
    this.name = "AIGenerationFailedError";
    this.tokensInput = options?.tokensInput;
    this.tokensOutput = options?.tokensOutput;
    this.finishReason = options?.finishReason;
    this.isTruncated = options?.isTruncated;
  }
}
