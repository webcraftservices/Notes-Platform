import type { MaterialType } from "@prisma/client";

/**
 * Single source of truth for "what file types does the platform accept,
 * and what MaterialType do they map to". Both the upload-URL request
 * handler and the actual upload-write handler check against this — never
 * trust the client's declared Content-Type alone (spec §87).
 */
export const ACCEPTED_MIME_TYPES: Record<string, MaterialType> = {
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PPTX",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "OTHER",
  "text/plain": "TEXT",
  "text/markdown": "TEXT",
  "text/csv": "TEXT",
  "application/csv": "TEXT",
  "text/tab-separated-values": "TEXT",
  "image/png": "IMAGE",
  "image/jpeg": "IMAGE",
  "image/jpg": "IMAGE",
  "image/webp": "IMAGE",
  "image/gif": "IMAGE",
  "image/heic": "IMAGE",
  "image/tiff": "IMAGE",
  "image/bmp": "IMAGE",
  "image/x-ms-bmp": "IMAGE",
  "audio/mpeg": "AUDIO",
  "audio/mp4": "AUDIO",
  "audio/wav": "AUDIO",
  "audio/x-wav": "AUDIO",
  "audio/aac": "AUDIO",
  "audio/ogg": "AUDIO",
  "audio/webm": "AUDIO",
  "audio/m4a": "AUDIO",
  "audio/x-m4a": "AUDIO",
  "video/mp4": "VIDEO",
  "video/webm": "VIDEO",
  "video/quicktime": "VIDEO",
};

export const LEGACY_UNSUPPORTED_OFFICE_MIMES = new Set([
  "application/msword",
  "application/vnd.ms-powerpoint",
  "application/vnd.ms-excel",
]);

export function normalizeBaseMimeType(mimeType: string | undefined | null): string {
  return ((mimeType ?? "").split(";")[0] ?? "").trim().toLowerCase();
}

export function isSpreadsheetMimeType(mimeType: string | undefined | null): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return base === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
}

export function isCsvMimeType(mimeType: string | undefined | null): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return base === "text/csv" || base === "application/csv" || base === "text/tab-separated-values";
}

export function isTsvMimeType(mimeType: string | undefined | null): boolean {
  return normalizeBaseMimeType(mimeType) === "text/tab-separated-values";
}

export function isMarkdownMimeType(mimeType: string | undefined | null): boolean {
  return normalizeBaseMimeType(mimeType) === "text/markdown";
}

export function isStructuredExtractableMimeType(mimeType: string | undefined | null): boolean {
  return isSpreadsheetMimeType(mimeType);
}

/**
 * Returns an actionable rejection message if the filename or MIME type represents an
 * unsupported legacy binary Office format (.doc, .ppt, .xls), instead of falsely
 * masquerading it as an OpenXML .docx/.pptx archive.
 */
export function isLegacyUnsupportedFormat(
  mimeType: string | undefined | null,
  filename?: string | null
): string | null {
  const base = normalizeBaseMimeType(mimeType);
  const ext = (filename ?? "").trim().toLowerCase().split(".").pop() ?? "";
  if (
    base === "application/msword" ||
    ext === "doc"
  ) {
    return "Legacy binary Word (.doc) files are not supported. Please convert/save the file as .docx and upload it again.";
  }
  if (
    base === "application/vnd.ms-powerpoint" ||
    ext === "ppt"
  ) {
    return "Legacy binary PowerPoint (.ppt) files are not supported. Please convert/save the file as .pptx and upload it again.";
  }
  if (
    base === "application/vnd.ms-excel" ||
    ext === "xls"
  ) {
    return "Legacy binary Excel (.xls) files are not supported. Please convert/save the file as .xlsx or .csv and upload it again.";
  }
  return null;
}

export function resolveMaterialType(mimeType: string | undefined): MaterialType | null {
  // Normalize: strip any parameters (e.g. "audio/webm;codecs=opus") and lowercase
  const base = normalizeBaseMimeType(mimeType);
  return ACCEPTED_MIME_TYPES[base] ?? null;
}

export function isAudioType(type: MaterialType) {
  return type === "AUDIO";
}
export function isVideoType(type: MaterialType) {
  return type === "VIDEO";
}
export function isImageType(type: MaterialType) {
  return type === "IMAGE";
}
export function isPdfType(type: MaterialType) {
  return type === "PDF";
}
export function isDocxType(type: MaterialType) {
  return type === "DOCX";
}
export function isPptxType(type: MaterialType) {
  return type === "PPTX";
}
export function isTextType(type: MaterialType) {
  return type === "TEXT";
}

/** Extensions used only for the display filename fallback — never trusted for type detection. */
export function guessExtension(mimeType: string): string {
  // Strip parameters and normalize to base type (e.g. "audio/webm;codecs=opus" -> "audio/webm")
  const base = ((mimeType ?? "").split(";")[0] ?? "").trim().toLowerCase();
  const map: Record<string, string> = {
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.ms-powerpoint": "ppt",
    "text/plain": "txt",
    "text/markdown": "md",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/tiff": "tiff",
    "image/bmp": "bmp",
    "image/x-ms-bmp": "bmp",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/webm": "webm",
    "audio/m4a": "m4a",
    "audio/x-m4a": "m4a",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
  };
  return map[base] ?? "bin";
}
