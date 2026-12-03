import fs from "node:fs/promises";
import sharp, { type Sharp, type FitEnum } from "sharp";
import { createCanvas } from "@napi-rs/canvas";

/**
 * RapidOCR (PP-OCRv4 ONNX) local OCR and PDF page rasterization engine.
 *
 * Uses `@gutenye/ocr-common` (`MIT`), `@gutenye/ocr-models` (`MIT` wrapper +
 * Apache-2.0 PP-OCRv4 ONNX weights), and `onnxruntime-node` (`MIT`), bound
 * directly to Zenote's single `sharp` instance so only one native `libvips`
 * runtime is ever loaded in-process. Zero network calls, zero external Python
 * runtime, and zero paid API calls are required.
 */

export const MAX_OCR_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_OCR_IMAGE_DIMENSION_PX = 8_000;
export const OCR_PREPROCESS_MAX_LONG_SIDE_PX = 2_400;
export const DEFAULT_OCR_PAGE_TIMEOUT_MS = 30_000;
export const MAX_PDF_OCR_PAGES = 80;
export const MAX_PDF_RENDER_PIXELS = 4_000_000;

export interface OcrTextLine {
  text: string;
  confidence: number;
  box?: number[][];
}

export interface OcrResult {
  text: string;
  lines: OcrTextLine[];
  meanConfidence: number;
  width: number;
  height: number;
  engine: "rapidocr-onnx";
}

interface RawOcrDetector {
  detect(image: { data: Uint8Array; width: number; height: number }): Promise<{
    texts: Array<{ text: string; mean: number; box?: number[][] }>;
  }>;
}

const OCR_SINGLETON_SYMBOL = Symbol.for("zenote.ocr.rapidOcrSingletonPromise");

function getSharedOcrInstance(): Promise<RawOcrDetector> {
  const globalObj = globalThis as unknown as {
    [OCR_SINGLETON_SYMBOL]?: Promise<RawOcrDetector>;
  };
  if (!globalObj[OCR_SINGLETON_SYMBOL]) {
    globalObj[OCR_SINGLETON_SYMBOL] = (async () => {
      const [commonMod, splitMod, modelsMod, ortMod] = await Promise.all([
        import("@gutenye/ocr-common"),
        import("@gutenye/ocr-common/splitIntoLineImages"),
        import("@gutenye/ocr-models/node"),
        import("onnxruntime-node"),
      ]);

      const BaseOcr = (commonMod.default ?? commonMod) as unknown as {
        create: (options?: Record<string, unknown>) => Promise<RawOcrDetector>;
      };
      const FileUtilsBase = commonMod.FileUtilsBase;
      const ImageRawBase = commonMod.ImageRawBase;
      const registerBackend = commonMod.registerBackend;
      const splitIntoLineImages = splitMod.splitIntoLineImages;
      const defaultModels = (modelsMod as unknown as { default: unknown }).default ?? modelsMod;
      const InferenceSession = ortMod.InferenceSession;

      class SingleSharpFileUtils extends FileUtilsBase {
        static async read(filePath: string) {
          return fs.readFile(filePath, "utf8");
        }
      }

      class SingleSharpImageRaw extends ImageRawBase {
        #sharpInstance: Sharp;

        static async open(filePath: string) {
          const res = await sharp(filePath)
            .ensureAlpha(1)
            .raw()
            .toBuffer({ resolveWithObject: true });
          return new SingleSharpImageRaw({
            data: res.data,
            width: res.info.width,
            height: res.info.height,
          });
        }

        constructor(imageRawData: {
          data: Uint8Array | Uint8ClampedArray;
          width: number;
          height: number;
        }) {
          super(imageRawData);
          this.#sharpInstance = sharp(imageRawData.data, {
            raw: {
              width: imageRawData.width,
              height: imageRawData.height,
              channels: 4,
            },
          });
        }

        async resize(size: { width?: number; height?: number; fit?: keyof FitEnum }) {
          const res = await this.#sharpInstance
            .clone()
            .resize({
              width: size.width,
              height: size.height,
              fit: size.fit ?? "contain",
            })
            .raw()
            .toBuffer({ resolveWithObject: true });
          this.data = res.data;
          this.width = res.info.width;
          this.height = res.info.height;
          this.#sharpInstance = sharp(res.data, {
            raw: {
              width: res.info.width,
              height: res.info.height,
              channels: 4,
            },
          });
          return this;
        }
      }

      registerBackend({
        FileUtils: SingleSharpFileUtils as unknown as typeof FileUtilsBase,
        ImageRaw: SingleSharpImageRaw as unknown as typeof ImageRawBase,
        InferenceSession: InferenceSession as unknown as Parameters<typeof registerBackend>[0]["InferenceSession"],
        splitIntoLineImages,
        defaultModels: defaultModels as Parameters<typeof registerBackend>[0]["defaultModels"],
      });

      const intraOpNumThreads = process.env.ONNX_INTRA_OP_NUM_THREADS
        ? Math.max(1, parseInt(process.env.ONNX_INTRA_OP_NUM_THREADS, 10))
        : 2;
      const interOpNumThreads = process.env.ONNX_INTER_OP_NUM_THREADS
        ? Math.max(1, parseInt(process.env.ONNX_INTER_OP_NUM_THREADS, 10))
        : 1;
      const enableCpuMemArena = process.env.ONNX_ENABLE_CPU_MEM_ARENA !== "false";

      return BaseOcr.create({
        onnxOptions: {
          intraOpNumThreads,
          interOpNumThreads,
          enableCpuMemArena,
          graphOptimizationLevel: "all",
        },
      });
    })().catch((err) => {
      delete globalObj[OCR_SINGLETON_SYMBOL];
      throw err;
    });
  }
  return globalObj[OCR_SINGLETON_SYMBOL]!;
}

/**
 * Sorts OCR lines into spatial top-to-bottom, left-to-right reading order while
 * inserting paragraph breaks on elevated vertical gaps. Handles mild skew gracefully.
 */
export function reconstructOcrLinesText(lines: OcrTextLine[]): string {
  const nonEmpty = lines.filter((l) => l.text.trim().length > 0);
  if (nonEmpty.length === 0) return "";

  const positioned = nonEmpty.map((l, idx) => {
    const box = l.box;
    if (box && box.length >= 4) {
      const ys = box.map((p) => p[1] ?? 0);
      const xs = box.map((p) => p[0] ?? 0);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const minX = Math.min(...xs);
      const height = Math.max(8, maxY - minY);
      return { text: l.text.trim(), y: minY, height, x: minX, idx };
    }
    return { text: l.text.trim(), y: idx * 20, height: 14, x: 0, idx };
  });

  // Cluster into visual horizontal rows using line height tolerance
  positioned.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Array<{ y: number; height: number; items: typeof positioned }> = [];

  for (const item of positioned) {
    const tol = Math.max(6, item.height * 0.55);
    const matchingRow = rows.find((r) => Math.abs(r.y - item.y) <= tol);
    if (matchingRow) {
      matchingRow.items.push(item);
      matchingRow.y =
        matchingRow.items.reduce((sum, it) => sum + it.y, 0) / matchingRow.items.length;
      matchingRow.height = Math.max(matchingRow.height, item.height);
    } else {
      rows.push({ y: item.y, height: item.height, items: [item] });
    }
  }

  rows.sort((a, b) => a.y - b.y);
  const outLines: string[] = [];
  let prevY: number | null = null;
  let prevHeight = 14;

  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    const rowText = row.items.map((it) => it.text).join("  ");
    if (prevY !== null) {
      const gap = row.y - prevY;
      if (gap > Math.max(prevHeight * 2.1, 26)) {
        outLines.push("");
      }
    }
    outLines.push(rowText);
    prevY = row.y;
    prevHeight = row.height;
  }

  return outLines.join("\n").trim();
}

/**
 * Safely validates, normalizes orientation/color, and downscales oversized
 * images without modifying the original persisted object in storage.
 */
async function preprocessImageForOcr(
  buffer: Buffer,
  signal?: AbortSignal
): Promise<{ data: Uint8Array; width: number; height: number }> {
  signal?.throwIfAborted();
  if (buffer.byteLength === 0) {
    throw new Error("Cannot run OCR on an empty image buffer.");
  }
  if (buffer.byteLength > MAX_OCR_IMAGE_BYTES) {
    throw new Error(
      `Image exceeds the maximum supported size for OCR (${Math.round(
        buffer.byteLength / (1024 * 1024)
      )} MB; limit is ${Math.round(MAX_OCR_IMAGE_BYTES / (1024 * 1024))} MB).`
    );
  }

  // Validate pixel dimensions BEFORE decoding the full bitmap (pixel-bomb defense)
  const meta = await sharp(buffer, { limitInputPixels: MAX_OCR_IMAGE_DIMENSION_PX * MAX_OCR_IMAGE_DIMENSION_PX }).metadata();
  signal?.throwIfAborted();

  const rawWidth = meta.width ?? 0;
  const rawHeight = meta.height ?? 0;
  if (rawWidth <= 0 || rawHeight <= 0) {
    throw new Error("The uploaded image appears corrupted or has unreadable dimensions.");
  }
  if (rawWidth > MAX_OCR_IMAGE_DIMENSION_PX || rawHeight > MAX_OCR_IMAGE_DIMENSION_PX) {
    throw new Error(
      `Image dimensions (${rawWidth}×${rawHeight}) exceed the maximum supported OCR size (${MAX_OCR_IMAGE_DIMENSION_PX}×${MAX_OCR_IMAGE_DIMENSION_PX}px).`
    );
  }

  let pipeline = sharp(buffer, {
    limitInputPixels: MAX_OCR_IMAGE_DIMENSION_PX * MAX_OCR_IMAGE_DIMENSION_PX,
    failOn: "error",
  })
    .rotate() // Respect EXIF camera orientation on phone whiteboard photos
    .flatten({ background: { r: 255, g: 255, b: 255 } });

  const longSide = Math.max(rawWidth, rawHeight);
  if (longSide > OCR_PREPROCESS_MAX_LONG_SIDE_PX) {
    pipeline = pipeline.resize({
      width: rawWidth >= rawHeight ? OCR_PREPROCESS_MAX_LONG_SIDE_PX : undefined,
      height: rawHeight > rawWidth ? OCR_PREPROCESS_MAX_LONG_SIDE_PX : undefined,
      fit: "inside",
      withoutEnlargement: true,
    });
  } else if (longSide < 480 && longSide > 0) {
    // Upscale tiny low-res text snippets cleanly (capped at 1200px) so DBNet detects small fonts reliably
    const targetScale = Math.min(2.5, 960 / longSide);
    pipeline = pipeline.resize({
      width: Math.round(rawWidth * targetScale),
      height: Math.round(rawHeight * targetScale),
      kernel: "lanczos3",
    });
  }

  const raw = await pipeline.ensureAlpha(1).raw().toBuffer({ resolveWithObject: true });
  signal?.throwIfAborted();

  return {
    data: new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength),
    width: raw.info.width,
    height: raw.info.height,
  };
}

/**
 * In-process concurrency semaphore to bound ONNX runtime native heap allocations
 * and prevent CPU saturation across concurrent requests or multi-page PDF rasterization.
 */
export class OcrConcurrencyLimiter {
  private readonly maxConcurrency: number;
  private running = 0;
  private readonly queue: Array<() => void> = [];

  constructor(maxConcurrency = 2) {
    this.maxConcurrency = maxConcurrency;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.running < this.maxConcurrency) {
      this.running++;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          this.running--;
          this.dispatchNext();
        }
      };
    }

    return new Promise<() => void>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const dispatch = () => {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        this.running++;
        let released = false;
        resolve(() => {
          if (!released) {
            released = true;
            this.running--;
            this.dispatchNext();
          }
        });
      };

      if (signal) {
        onAbort = () => {
          const idx = this.queue.indexOf(dispatch);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(signal.reason instanceof Error ? signal.reason : new Error("OCR concurrency acquire cancelled."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.queue.push(dispatch);
    });
  }

  private dispatchNext(): void {
    if (this.running < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next();
    }
  }

  getActiveCount(): number {
    return this.running;
  }

  getQueueDepth(): number {
    return this.queue.length;
  }
}

export const ocrLimiter = new OcrConcurrencyLimiter(
  process.env.MAX_CONCURRENT_OCR ? Math.max(1, parseInt(process.env.MAX_CONCURRENT_OCR, 10)) : 2
);

/**
 * Executes local RapidOCR (PP-OCRv4 ONNX) against an encoded image buffer
 * (PNG, JPEG, WebP, GIF, TIFF, HEIC-if-libvips-supported) with timeout & cancellation support.
 */
export async function runRapidOcrOnImageBuffer(
  buffer: Buffer,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<OcrResult> {
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_OCR_PAGE_TIMEOUT_MS;
  signal?.throwIfAborted();

  const prepared = await preprocessImageForOcr(buffer, signal);
  signal?.throwIfAborted();

  const ocr = await getSharedOcrInstance();
  signal?.throwIfAborted();

  const release = await ocrLimiter.acquire(signal);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const detectionPromise = ocr.detect({
      data: prepared.data,
      width: prepared.width,
      height: prepared.height,
    });

    const guardPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`OCR processing timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("OCR cancelled."));
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });

    const detected = await Promise.race([detectionPromise, guardPromise]).finally(() => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    });

    const lines: OcrTextLine[] = (detected.texts ?? [])
      .map((entry) => ({
        text: typeof entry.text === "string" ? entry.text.trim() : "",
        confidence: typeof entry.mean === "number" && Number.isFinite(entry.mean) ? entry.mean : 0,
        box: entry.box,
      }))
      .filter((entry) => entry.text.length > 0);

    const text = reconstructOcrLinesText(lines);
    const meanConfidence =
      lines.length > 0
        ? Math.round((lines.reduce((acc, l) => acc + l.confidence, 0) / lines.length) * 1000) / 1000
        : 0;

    return {
      text,
      lines,
      meanConfidence,
      width: prepared.width,
      height: prepared.height,
      engine: "rapidocr-onnx",
    };
  } finally {
    release();
  }
}

/**
 * Renders a single pdfjs page object to a bounded PNG buffer using `@napi-rs/canvas`
 * so selective OCR can run without Poppler or Ghostscript binaries.
 */
export async function renderPdfPageToPngBuffer(
  page: {
    getViewport: (params: { scale: number }) => { width: number; height: number };
    render: (params: {
      canvasContext: unknown;
      viewport: { width: number; height: number };
    }) => { promise: Promise<void> };
  },
  options?: { signal?: AbortSignal; maxPixels?: number; targetScale?: number }
): Promise<Buffer> {
  options?.signal?.throwIfAborted();
  const baseViewport = page.getViewport({ scale: 1.0 });
  const basePixels = Math.max(1, baseViewport.width * baseViewport.height);
  const maxPixels = options?.maxPixels ?? MAX_PDF_RENDER_PIXELS;
  const desiredScale = options?.targetScale ?? 2.0;
  const safeScale = Math.max(0.5, Math.min(desiredScale, Math.sqrt(maxPixels / basePixels)));

  const viewport = page.getViewport({ scale: safeScale });
  const width = Math.max(1, Math.floor(viewport.width));
  const height = Math.max(1, Math.floor(viewport.height));

  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");

  // Paint opaque white background so transparent PDF vector pages don't render black
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);

  await page.render({
    canvasContext: context as unknown,
    viewport,
  }).promise;

  options?.signal?.throwIfAborted();
  return canvas.toBuffer("image/png");
}

/**
 * Custom CanvasFactory for pdfjs-dist in Node.js using @napi-rs/canvas.
 */
export class NapiCanvasFactory {
  create(width: number, height: number) {
    const canvas = createCanvas(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
    return {
      canvas,
      context: canvas.getContext("2d"),
    };
  }

  reset(
    canvasAndContext: { canvas: { width: number; height: number }; context: unknown },
    width: number,
    height: number
  ) {
    if (canvasAndContext?.canvas) {
      canvasAndContext.canvas.width = Math.max(1, Math.floor(width));
      canvasAndContext.canvas.height = Math.max(1, Math.floor(height));
    }
  }

  destroy(canvasAndContext: { canvas: { width: number; height: number }; context: unknown }) {
    if (canvasAndContext?.canvas) {
      canvasAndContext.canvas.width = 0;
      canvasAndContext.canvas.height = 0;
    }
  }
}
