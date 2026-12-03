import { isLegacyUnsupportedFormat } from "@/lib/mime";

/**
 * Header-only signature inspector and container validator (Phase H).
 *
 * Designed to avoid ESM/CJS bundler friction in `dist/workers/index.cjs` while
 * enforcing magic-byte verification across:
 *   - `POST /api/materials/upload-url` (extension + declared MIME sanity)
 *   - `PUT /api/storage/upload` (local disk write pre-check)
 *   - `PUT /api/materials/[materialId]/upload-relay` (S3 relay pre-check)
 *   - `POST /api/materials/[materialId]/complete` (4 KB range header check)
 *   - `DocumentProcessingService` (pre-parse content verification)
 */

export type DetectedBinaryFormat =
  | "pdf"
  | "ole2_legacy_office"
  | "zip_container"
  | "docx"
  | "pptx"
  | "xlsx"
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "tiff"
  | "heic"
  | "bmp"
  | "mp3"
  | "wav"
  | "ogg"
  | "aac"
  | "webm"
  | "mp4_mov_m4a"
  | "executable_pe_elf"
  | "text_utf8"
  | "text_utf16"
  | "unknown_binary";

export interface SignatureValidationResult {
  valid: boolean;
  detectedFormat: DetectedBinaryFormat;
  userMessage?: string;
}

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP_HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif"]);
const MAX_ZIP_SNIFF_ENTRIES = 1_500;
const MAX_ZIP_SNIFF_BYTES = 20 * 1024 * 1024;

function normalizeBaseMime(mimeType: string | undefined | null): string {
  return ((mimeType ?? "").split(";")[0] ?? "").trim().toLowerCase();
}

function getLowerExtension(filename: string | undefined | null): string {
  if (!filename) return "";
  const trimmed = filename.trim();
  const dotIdx = trimmed.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return "";
  return trimmed.slice(dotIdx + 1).toLowerCase();
}

const EXPECTED_EXTENSIONS_BY_MIME: Record<string, ReadonlySet<string>> = {
  "application/pdf": new Set(["pdf"]),
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": new Set(["docx"]),
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": new Set(["pptx"]),
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": new Set(["xlsx"]),
  "text/plain": new Set(["txt", "text", "log", "md"]),
  "text/markdown": new Set(["md", "markdown", "txt"]),
  "text/csv": new Set(["csv", "txt"]),
  "application/csv": new Set(["csv", "txt"]),
  "text/tab-separated-values": new Set(["tsv", "txt"]),
  "image/png": new Set(["png"]),
  "image/jpeg": new Set(["jpg", "jpeg", "jfif"]),
  "image/jpg": new Set(["jpg", "jpeg", "jfif"]),
  "image/webp": new Set(["webp"]),
  "image/gif": new Set(["gif"]),
  "image/heic": new Set(["heic", "heif"]),
  "image/tiff": new Set(["tif", "tiff"]),
  "image/bmp": new Set(["bmp"]),
  "image/x-ms-bmp": new Set(["bmp"]),
  "audio/mpeg": new Set(["mp3"]),
  "audio/mp4": new Set(["m4a", "mp4"]),
  "audio/wav": new Set(["wav"]),
  "audio/x-wav": new Set(["wav"]),
  "audio/aac": new Set(["aac"]),
  "audio/ogg": new Set(["ogg", "oga"]),
  "audio/webm": new Set(["webm", "weba"]),
  "audio/m4a": new Set(["m4a"]),
  "audio/x-m4a": new Set(["m4a"]),
  "video/mp4": new Set(["mp4", "m4v"]),
  "video/webm": new Set(["webm"]),
  "video/quicktime": new Set(["mov", "qt"]),
};

/**
 * Validates extension + declared MIME consistency BEFORE issuing an upload URL.
 * Catches legacy `.doc`/`.ppt`/`.xls` files and obvious extension spoofing early.
 */
export function validateDeclaredUploadMetadata(
  filename: string | undefined | null,
  mimeType: string | undefined | null
): { ok: true } | { ok: false; status: 415; message: string; code: string } {
  const legacyReason = isLegacyUnsupportedFormat(mimeType, filename);
  if (legacyReason) {
    return {
      ok: false,
      status: 415,
      message: legacyReason,
      code: "UNSUPPORTED_LEGACY_FORMAT",
    };
  }

  const baseMime = normalizeBaseMime(mimeType);
  const ext = getLowerExtension(filename);
  if (ext && EXPECTED_EXTENSIONS_BY_MIME[baseMime]) {
    const allowed = EXPECTED_EXTENSIONS_BY_MIME[baseMime]!;
    if (!allowed.has(ext)) {
      return {
        ok: false,
        status: 415,
        message: `File extension ".${ext}" does not match the declared file type (${baseMime}). Please upload a valid file without renaming its extension.`,
        code: "FILE_EXTENSION_MISMATCH",
      };
    }
  }

  return { ok: true };
}

function startsWithAt(buf: Buffer, sig: Buffer, offset = 0): boolean {
  if (buf.byteLength < offset + sig.byteLength) return false;
  return buf.subarray(offset, offset + sig.byteLength).equals(sig);
}

function looksLikeUtf16Text(buf: Buffer): boolean {
  if (buf.byteLength < 2) return false;
  return (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff);
}

function looksLikeUtf8Text(buf: Buffer): boolean {
  if (buf.byteLength === 0) return true;
  // Reject NUL bytes (strongly indicative of binary files) or raw binary magic headers
  for (let i = 0; i < Math.min(buf.byteLength, 8192); i++) {
    const b = buf[i]!;
    if (b === 0x00) return false;
  }
  // Allow incomplete trailing UTF-8 multibyte sequence when sniffing a prefix slice
  const sliceLen = Math.min(buf.byteLength, 4096);
  let suspiciousControls = 0;
  let checked = 0;
  for (let i = 0; i < sliceLen; i++) {
    const b = buf[i]!;
    checked++;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      suspiciousControls++;
    }
  }
  if (checked > 0 && suspiciousControls / checked > 0.05) {
    return false;
  }
  // Validate strict UTF-8 up to last full character boundary (trim up to 3 trailing continuation bytes)
  let checkEnd = sliceLen;
  while (checkEnd > 0 && (buf[checkEnd - 1]! & 0xc0) === 0x80 && sliceLen - checkEnd < 3) {
    checkEnd--;
  }
  if (checkEnd > 0 && (buf[checkEnd - 1]! & 0x80) !== 0 && (buf[checkEnd - 1]! & 0xc0) !== 0xc0) {
    // Lead byte right at truncated prefix boundary
    checkEnd--;
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    decoder.decode(buf.subarray(0, checkEnd));
    return true;
  } catch {
    return false;
  }
}

/**
 * Synchronously classifies magic bytes from a buffer (at least first 16-4096 bytes recommended).
 * Note: for ZIP containers (`.docx`, `.pptx`, `.xlsx`), returns `"zip_container"` unless
 * an async OOXML inner inspection is performed via `validateUploadedBufferSignature`.
 */
export function detectMagicFormat(headerBuffer: Buffer): DetectedBinaryFormat {
  if (headerBuffer.byteLength === 0) return "unknown_binary";

  // 1. Executables
  if (
    (headerBuffer.byteLength >= 2 && headerBuffer[0] === 0x4d && headerBuffer[1] === 0x5a) || // MZ (PE/EXE)
    startsWithAt(headerBuffer, Buffer.from([0x7f, 0x45, 0x4c, 0x46])) // \x7fELF
  ) {
    return "executable_pe_elf";
  }

  // 2. Legacy OLE2 Compound Document (.doc / .ppt / .xls)
  if (startsWithAt(headerBuffer, OLE2_MAGIC)) {
    return "ole2_legacy_office";
  }

  // 3. PDF (%PDF- anywhere in first 1024 bytes per PDF spec §7.5.2)
  const pdfWindow = headerBuffer.subarray(0, Math.min(headerBuffer.byteLength, 1024)).toString("latin1");
  if (pdfWindow.includes("%PDF-")) {
    return "pdf";
  }

  // 4. ZIP / OpenXML Office containers (PK\x03\x04 or empty PK\x05\x06 or spanned PK\x07\x08)
  if (
    headerBuffer.byteLength >= 4 &&
    headerBuffer[0] === 0x50 &&
    headerBuffer[1] === 0x4b &&
    ((headerBuffer[2] === 0x03 && headerBuffer[3] === 0x04) ||
      (headerBuffer[2] === 0x05 && headerBuffer[3] === 0x06))
  ) {
    return "zip_container";
  }

  // 5. Raster Images
  if (startsWithAt(headerBuffer, PNG_MAGIC)) return "png";
  if (headerBuffer.byteLength >= 3 && headerBuffer[0] === 0xff && headerBuffer[1] === 0xd8 && headerBuffer[2] === 0xff) {
    return "jpeg";
  }
  const head6 = headerBuffer.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  if (
    headerBuffer.byteLength >= 12 &&
    headerBuffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    headerBuffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  if (
    startsWithAt(headerBuffer, Buffer.from([0x49, 0x49, 0x2a, 0x00])) ||
    startsWithAt(headerBuffer, Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))
  ) {
    return "tiff";
  }
  if (headerBuffer.byteLength >= 2 && headerBuffer[0] === 0x42 && headerBuffer[1] === 0x4d) {
    return "bmp";
  }

  // 6. RIFF WAVE audio
  if (
    headerBuffer.byteLength >= 12 &&
    headerBuffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    headerBuffer.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return "wav";
  }

  // 7. ISO Base Media (MP4 / M4A / MOV / HEIC) via `ftyp` box
  if (headerBuffer.byteLength >= 12 && headerBuffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = headerBuffer.subarray(8, 12).toString("ascii").toLowerCase();
    if (WEBP_HEIC_BRANDS.has(brand)) return "heic";
    return "mp4_mov_m4a";
  }

  // 8. EBML / WebM / MKV
  if (startsWithAt(headerBuffer, Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return "webm";
  }

  // 9. Ogg
  if (headerBuffer.byteLength >= 4 && headerBuffer.subarray(0, 4).toString("ascii") === "OggS") {
    return "ogg";
  }

  // 10. MP3 (ID3v2 tag or MPEG ADTS/frame sync) or AAC ADTS
  if (headerBuffer.byteLength >= 3 && headerBuffer.subarray(0, 3).toString("ascii") === "ID3") {
    return "mp3";
  }
  if (headerBuffer.byteLength >= 2 && headerBuffer[0] === 0xff) {
    const b1 = headerBuffer[1]!;
    // ADTS AAC frame sync: 0xFFF with layer == 00 (bits 2..1 == 0)
    if ((b1 & 0xf6) === 0xf0) return "aac";
    // MP3 sync: 11111111 111xxxxx (e.g. FB, FA, F3, F2, E3)
    if ((b1 & 0xe0) === 0xe0) return "mp3";
  }

  // 11. Text encodings (UTF-16 BOM or valid UTF-8 text)
  if (looksLikeUtf16Text(headerBuffer)) return "text_utf16";
  if (looksLikeUtf8Text(headerBuffer)) return "text_utf8";

  return "unknown_binary";
}

async function detectOoxmlSubtype(buffer: Buffer): Promise<"docx" | "pptx" | "xlsx" | "zip_container"> {
  if (buffer.byteLength > MAX_ZIP_SNIFF_BYTES) {
    return "zip_container";
  }
  try {
    const JSZipModule = await import("jszip");
    const JSZip = (JSZipModule.default ?? JSZipModule) as {
      loadAsync: (data: Buffer) => Promise<{ files: Record<string, unknown> }>;
    };
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files);
    if (names.length > MAX_ZIP_SNIFF_ENTRIES) {
      return "zip_container";
    }
    if (names.some((n) => n === "word/document.xml" || n.startsWith("word/"))) return "docx";
    if (names.some((n) => n === "ppt/presentation.xml" || n.startsWith("ppt/slides/"))) return "pptx";
    if (names.some((n) => n === "xl/workbook.xml" || n.startsWith("xl/worksheets/"))) return "xlsx";
    return "zip_container";
  } catch {
    return "zip_container";
  }
}

const ACCEPTED_MAGIC_BY_MIME: Record<string, ReadonlySet<DetectedBinaryFormat>> = {
  "application/pdf": new Set(["pdf"]),
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": new Set(["docx", "zip_container"]),
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": new Set(["pptx", "zip_container"]),
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": new Set(["xlsx", "zip_container"]),
  "text/plain": new Set(["text_utf8", "text_utf16"]),
  "text/markdown": new Set(["text_utf8", "text_utf16"]),
  "text/csv": new Set(["text_utf8", "text_utf16"]),
  "application/csv": new Set(["text_utf8", "text_utf16"]),
  "text/tab-separated-values": new Set(["text_utf8", "text_utf16"]),
  "image/png": new Set(["png"]),
  "image/jpeg": new Set(["jpeg"]),
  "image/jpg": new Set(["jpeg"]),
  "image/webp": new Set(["webp"]),
  "image/gif": new Set(["gif"]),
  "image/tiff": new Set(["tiff"]),
  "image/heic": new Set(["heic"]),
  "image/bmp": new Set(["bmp"]),
  "image/x-ms-bmp": new Set(["bmp"]),
  "audio/mpeg": new Set(["mp3"]),
  "audio/mp4": new Set(["mp4_mov_m4a"]),
  "audio/m4a": new Set(["mp4_mov_m4a"]),
  "audio/x-m4a": new Set(["mp4_mov_m4a"]),
  "audio/wav": new Set(["wav"]),
  "audio/x-wav": new Set(["wav"]),
  "audio/aac": new Set(["aac", "mp4_mov_m4a"]),
  "audio/ogg": new Set(["ogg"]),
  "audio/webm": new Set(["webm"]),
  "video/mp4": new Set(["mp4_mov_m4a"]),
  "video/quicktime": new Set(["mp4_mov_m4a"]),
  "video/webm": new Set(["webm"]),
};

/**
 * Validates actual file bytes (or a leading byte range) against the declared MIME type.
 * When `isFullBuffer` is true for OOXML formats, inspects the ZIP layout to ensure a `.xlsx`
 * isn't disguised as `.docx` (or vice versa) and rejects spoofed or legacy OLE2 binaries.
 */
export async function validateUploadedBytesSignature(input: {
  buffer: Buffer;
  mimeType: string | undefined | null;
  filename?: string | null;
  isFullBuffer?: boolean;
}): Promise<SignatureValidationResult> {
  const { buffer, mimeType, filename, isFullBuffer = false } = input;
  const baseMime = normalizeBaseMime(mimeType);

  if (buffer.byteLength === 0) {
    return {
      valid: false,
      detectedFormat: "unknown_binary",
      userMessage: "The uploaded file is empty.",
    };
  }

  let detected = detectMagicFormat(buffer);

  if (detected === "executable_pe_elf") {
    return {
      valid: false,
      detectedFormat: detected,
      userMessage: "Executable binary files are not allowed.",
    };
  }

  if (detected === "ole2_legacy_office") {
    return {
      valid: false,
      detectedFormat: detected,
      userMessage:
        "This appears to be a legacy binary Office file (.doc, .ppt, or .xls). Please save it as .docx, .pptx, or .xlsx and upload again.",
    };
  }

  const expectedZipSubtype =
    baseMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      ? "docx"
      : baseMime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        ? "pptx"
        : baseMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          ? "xlsx"
          : null;

  if (detected === "zip_container" && expectedZipSubtype && isFullBuffer) {
    detected = await detectOoxmlSubtype(buffer);
    if (detected !== expectedZipSubtype) {
      return {
        valid: false,
        detectedFormat: detected,
        userMessage: `File contents do not match the expected Office document format (${expectedZipSubtype.toUpperCase()}).`,
      };
    }
  }

  const allowed = ACCEPTED_MAGIC_BY_MIME[baseMime];
  if (!allowed) {
    const legacyReason = isLegacyUnsupportedFormat(baseMime, filename);
    return {
      valid: false,
      detectedFormat: detected,
      userMessage: legacyReason ?? "Unsupported file type.",
    };
  }

  // Some audio/video MP3 files lack ID3 and start directly with audio data frames after padding
  if (
    !allowed.has(detected) &&
    !(
      baseMime === "video/webm" &&
      detected === "webm"
    )
  ) {
    const displayDetected = detected === "text_utf8" || detected === "text_utf16" ? "plain text" : detected;
    return {
      valid: false,
      detectedFormat: detected,
      userMessage: `The uploaded file's contents (${displayDetected}) do not match its declared type (${baseMime}). Please upload an unmodified file with the correct format.`,
    };
  }

  return { valid: true, detectedFormat: detected };
}
