# Zenote Document Extraction, OCR & Multimodal Processing Architecture

## 1. Overview & Objectives

Zenote's document extraction pipeline converts unstructured, semi-structured, and rich media educational assets (PDFs, Word documents, PowerPoint presentations, spreadsheets, tabular data, plain text, markdown, whiteboard/page photos, and audio/video recordings) into structured, accessible, search-indexable, and AI-eligible text chunks.

The architecture prioritizes:
1. **Zero External SaaS Cost**: Local inference using free, open-source engines without paid external extraction APIs.
2. **Deterministic Security & Bounded Resource Usage**: Strict size limits, stream validation, timeout guards, and zip-bomb/DoS mitigation across all parsers.
3. **Single-Native-Binary Stability**: A unified `sharp` / `libvips` binding across image manipulation and OCR to prevent native runtime crashes.
4. **License Compliance**: Pure MIT / Apache-2.0 dependencies within the Node.js application process, and external, dynamically discovered LGPL FFmpeg binaries for audio/video media extraction without embedding GPL code in `package.json`.
5. **Zero Breaking Database Migrations**: Seamless mapping of extended formats (`CSV`, `TSV`, `XLSX`, `IMAGE`) into existing Prisma `MaterialType` enum values (`TEXT`, `OTHER`, `IMAGE`) and existing `MaterialChunk` / `ProcessingJob` schemas.

---

## 2. Supported Formats & MIME Routing

Upload routes enforce two layers of validation:
- **Client MIME normalization & validation** via `src/lib/mime.ts`.
- **Magic byte inspection** via `src/lib/file-signature.ts` before writing or processing payloads.

### Format Matrix

| Format / Extension | Declared MIME Type | Validated Magic Bytes | Stored `MaterialType` | Primary Extraction Engine |
|---|---|---|---|---|
| **PDF** (`.pdf`) | `application/pdf` | `%PDF-` (`25 50 44 46`) | `PDF` | `pdfjs-dist` + XY-cut layout engine; selective hybrid `rapidocr-onnx` |
| **Word DOCX** (`.docx`) | `application/vnd.openxmlformats-officedocument.wordprocessingml.document` | `PK\x03\x04` (`50 4B 03 04`) | `DOCX` | Mammoth HTML conversion + `turndown` GFM + OOXML OMML math converter |
| **PowerPoint PPTX** (`.pptx`) | `application/vnd.openxmlformats-officedocument.presentationml.presentation` | `PK\x03\x04` (`50 4B 03 04`) | `PPTX` | `jszip` slide XML traversal + shape text extraction |
| **Excel XLSX** (`.xlsx`) | `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` | `PK\x03\x04` (`50 4B 03 04`) | `OTHER` | `exceljs` streaming reader + Markdown table formatter |
| **CSV** (`.csv`) | `text/csv`, `application/csv` | Text verification (no null bytes) | `TEXT` | `csv-parse/sync` + auto-delimiter detection + GFM table |
| **TSV** (`.tsv`) | `text/tab-separated-values` | Text verification (no null bytes) | `TEXT` | `csv-parse/sync` (tab delimiter) + GFM table |
| **Markdown** (`.md`) | `text/markdown` | UTF-8 / UTF-16 BOM / text | `TEXT` | Native text decoder + BOM stripper |
| **Plain Text** (`.txt`) | `text/plain` | UTF-8 / UTF-16 BOM / text | `TEXT` | Native text decoder + BOM stripper |
| **Images** (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.tiff`, `.heic`) | `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/tiff`, `image/heic` | Header signatures (`\x89PNG`, `\xFF\xD8\xFF`, `RIFF...WEBP`, `GIF8`, `II*`, `MM*`, `ftyp`) | `IMAGE` | `sharp` preprocessing + `@gutenye/ocr-common` (PP-OCRv4 ONNX) |
| **Audio** (`.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`, `.webm`) | `audio/mpeg`, `audio/wav`, `audio/mp4`, `audio/aac`, etc. | `ID3` / `\xFF\xFB`, `RIFF...WAVE`, `ftyp`, `OggS` | `AUDIO` | LGPL FFprobe validation + SpeechService (AssemblyAI / Whisper) |
| **Video** (`.mp4`, `.webm`, `.mov`) | `video/mp4`, `video/webm`, `video/quicktime` | `ftyp`, `\x1A\x45\xDF\xA3` | `VIDEO` | LGPL FFmpeg audio extraction to 16 kHz mono MP3 + keyframe extraction |

### Legacy Unsupported Formats
Legacy binary Microsoft Office files (`.doc`, `.ppt`, `.xls`) are explicitly rejected with friendly actionable guidance (`isLegacyUnsupportedFormat` in `src/lib/mime.ts`) directing students to save and upload as `.docx`, `.pptx`, or `.xlsx`/`.csv`.

---

## 3. Local Extraction Architecture

Document processing is centralized in `src/lib/services/document-processing-local.ts` and structured helper modules:

### 3.1 PDF Extraction & XY-Cut Layout Analysis
- Employs `pdfjs-dist` with custom layout reconstruction (`pdf-layout-engine.ts`).
- Detects multi-column academic and lecture slide layouts via dynamic slice-gap analysis and whole-band projection void detection.
- **Selective Hybrid OCR**: If a page contains fewer than 40 extractable characters or if over 85% of its visual area is covered by raster bitmap scans, the engine selectively renders that individual page to a PNG buffer via `NapiCanvasFactory` / `@napi-rs/canvas` and applies RapidOCR. Vector pages remain fast and crisp; scanned pages are transparently transcribed.

### 3.2 Microsoft Word DOCX & OMML Math Extraction
- Converts OOXML Word documents using Mammoth.
- Parses Word mathematical structures (`w:drawing`, `m:oMath`, `m:oMathPara`) via `src/lib/omml-to-latex.ts`.
- Maps fractions (`m:f`), radicals (`m:rad`), superscripts/subscripts (`m:sSup`, `m:sSub`), matrices (`m:m`), delimiters (`m:d`), and Greek/operator symbols to standard LaTeX expressions (`$...$` and `$$...$$`), ensuring formulas are fully preserved for STEM learning and AI tutoring.

### 3.3 Spreadsheets & Tabular Data
- **CSV/TSV**: Uses `csv-parse/sync` with delimiter sniffing (`detectCsvDelimiter`). Formats tabular rows into standard GitHub Flavored Markdown (GFM) tables, batched into logical page groups (60 rows per page) to respect downstream context windows.
- **Excel XLSX**: Uses `exceljs` (`src/lib/services/structured-extractors.ts`). Iterates through workbooks, enforces safety bounds (max 30 sheets, max 3,000 rows/sheet, max 80 columns), extracts formula values or calculated results, and outputs Markdown tables tagged by sheet name.

---

## 4. Optical Character Recognition (OCR) Engine

Located in `src/lib/services/ocr-rapid.ts`.

### 4.1 Architecture & Single-`sharp` Runtime
- Powered by `@gutenye/ocr-common` and `@gutenye/ocr-models` using PaddleOCR's PP-OCRv4 detection (DBNet) and recognition (SVTR) models in ONNX format via `onnxruntime-node`.
- **Custom Backend Integration**: Rather than loading `@gutenye/ocr-node` (which depends on an isolated `sharp` package and risks dual `libvips` conflicts), Zenote binds `@gutenye/ocr-common` to its existing top-level `sharp` instance via `registerBackend`.
- **Canvas Rendering**: Uses `@napi-rs/canvas` (`NapiCanvasFactory`) to rasterize PDF pages in Node.js without requiring external Ghostscript or Poppler binaries.

### 4.2 Preprocessing & Bounded Execution
- **Orientation Normalization**: Applies EXIF auto-rotation for mobile camera snapshots.
- **Dynamic Rescaling**: Downscales images whose long side exceeds 2,400 px to preserve memory; cleanly upscales small text snippets (<480 px) with Lanczos3 filtering for higher character recognition accuracy.
- **Hard Execution Limits**: Enforces `MAX_OCR_IMAGE_DIMENSION_PX = 8000`, `MAX_OCR_IMAGE_BYTES = 25MB`, and a 30-second per-page timeout with `AbortSignal` propagation.

---

## 5. Media & Audio Extraction with LGPL FFmpeg

Located in `src/lib/services/media-ffmpeg.ts` and integrated into `src/lib/transcription.ts`.

### 5.1 Safe Subprocess Execution
- Subprocess invocations use `execFile` with `shell: false` and explicit argument arrays, preventing command-injection attacks.
- Execution operates with strict timeouts (`FFMPEG_DEFAULT_TIMEOUT_MS = 120_000`, `FFPROBE_DEFAULT_TIMEOUT_MS = 15_000`) and cleans up temporary working directories under `os.tmpdir()` in `finally` blocks.

### 5.2 Dynamic Binary Resolution
- Discovers FFmpeg and FFprobe binaries via:
  1. `FFMPEG_PATH` and `FFPROBE_PATH` environment variables.
  2. Local system directory (`%LOCALAPPDATA%/zenote-tools/ffmpeg` on Windows or `/usr/local/bin` on Linux).
  3. Standard system `PATH`.
- **Licensing Guard**: `inspectFfmpegVersionAndLicense()` probes `-version` output. Zenote verifies LGPL builds (`--disable-gpl` or lack of `--enable-gpl`) to maintain commercial distribution compliance.

### 5.3 Audio Pre-compression & Keyframe Extraction
- Converts video audio tracks to 16 kHz mono MP3 (`libmp3lame`, 48 kbps), reducing payload sizes by ~85–90% before forwarding to SpeechService. This enables videos exceeding 25 MB to bypass transcription size limits.
- Extracts up to 12 evenly spaced keyframes (`extractBoundedVideoKeyframes`, max width 1280 px) with timestamp metadata for slide/lecture board OCR.

---

## 6. Chunking, AI Eligibility & Data Continuity

### 6.1 Chunking Pipeline
- `src/lib/chunking.ts` provides deterministic, dependency-free sliding-window chunking (`chunkText` and `chunkStructuredText`).
- **CJK & Long-Token Protection**: `tokenizeForChunking` splits unbroken CJK character sequences (>60 chars) into 24-character slices, and non-URL unbroken strings (>240 chars) into 120-character units, preventing context-window blowouts.
- **Provenance Preservation**: Chunks preserve `pageNumber`, `sheetName`, and section headings in metadata.

### 6.2 AI Eligibility
- Materials of type `IMAGE`, `TEXT`, `DOCX`, `PPTX`, `PDF`, and `OTHER` (spreadsheets) are flagged as `isSearchable: true` and eligible for vector embedding once extraction succeeds.
- Zero Prisma schema modifications were required: `CSV`, `TSV`, and `MD` map to `TEXT`; `XLSX` maps to `OTHER`; camera/whiteboard uploads map to `IMAGE`.

---

## 7. Open-Source Dependency & Licensing Inventory

All newly integrated processing packages have been audited for permissive open-source licensing:

| Package | Version | License | Primary Purpose |
|---|---|---|---|
| `@gutenye/ocr-common` | `^1.4.9` | MIT | Core OCR detection & recognition abstraction |
| `@gutenye/ocr-models` | `^1.4.2` | Apache-2.0 / MIT | PP-OCRv4 ONNX model weights and configuration |
| `onnxruntime-node` | `^1.31.1` | MIT | Hardware-accelerated local ONNX inference engine |
| `@napi-rs/canvas` | `^1.2.1` | MIT | Pure N-API high-performance Skia canvas for PDF rendering |
| `exceljs` | `^4.4.0` | MIT | Excel XLSX streaming workbook reader |
| `csv-parse` | `^7.0.3` | MIT | Fast, standards-compliant CSV and TSV parser |
| `turndown` | `^7.2.5` | MIT | HTML to Markdown converter |
| `turndown-plugin-gfm` | `^1.0.2` | MIT | GitHub Flavored Markdown table extensions for Turndown |
| `@types/turndown` | `^5.0.6` | MIT | TypeScript type definitions |
| **FFmpeg / FFprobe** | `7.x` | LGPLv2.1+ | External binary for audio transcoding & keyframes |

### Evaluation of Deferred Tools
During architectural assessment, several heavier tools were evaluated and explicitly deferred:
- **Docling**: High quality, but requires Python runtime dependencies (~2 GB), CUDA/PyTorch, and significant container bloat, conflicting with Zenote's pure Node.js worker footprint.
- **Pix2Text**: Specialized in formula OCR, but relies on PyTorch/Python toolchains and complex multi-model pipelines.
- **Tesseract.js**: Significant WASM overhead, slower inference times on multi-page documents, and inferior accuracy on rotated whiteboard images compared to PP-OCRv4 ONNX.
