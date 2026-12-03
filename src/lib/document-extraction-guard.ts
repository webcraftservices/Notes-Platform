import type { Material } from "@prisma/client";
import { isStructuredExtractableMimeType } from "@/lib/mime";
import type { ExtractedDocumentPage } from "@/lib/services/interfaces";

/**
 * Material types this pipeline extracts text from natively or via local OCR.
 * Spreadsheets (`.xlsx`, stored as `MaterialType.OTHER`) are gated explicitly by
 * `isStructuredExtractableMimeType(material.mimeType)` so arbitrary `OTHER` blobs
 * without a supported MIME type are not blindly queued.
 */
export const DOCUMENT_EXTRACTION_TYPES: ReadonlySet<Material["type"]> = new Set([
  "PDF",
  "DOCX",
  "PPTX",
  "TEXT",
  "IMAGE",
]);

export function isMaterialEligibleForDocumentExtraction(material: {
  type: Material["type"];
  mimeType?: string | null;
}): boolean {
  if (DOCUMENT_EXTRACTION_TYPES.has(material.type)) return true;
  if (material.type === "OTHER" && isStructuredExtractableMimeType(material.mimeType)) return true;
  return false;
}

/**
 * Pure decision function: should this Material get a DOCUMENT_EXTRACTION
 * job queued? Keeps upload-completion and Google-import eligibility identical.
 */
export function shouldQueueDocumentExtraction(material: {
  type: Material["type"];
  mimeType?: string | null;
  extractedText: string | null;
  storageKey: string | null;
}): boolean {
  if (!isMaterialEligibleForDocumentExtraction(material)) return false;
  if (!material.storageKey) return false;
  if (material.extractedText && material.extractedText.trim().length > 0) return false;
  return true;
}

/**
 * Decides what to persist to Material.extractedPages from a
 * DocumentProcessingService.extractText() result. Pure and DB-free.
 */
export function resolveExtractedPages(
  result: { text: string; pages?: ExtractedDocumentPage[] }
): ExtractedDocumentPage[] | null {
  return result.pages && result.pages.length > 0 ? result.pages : null;
}
