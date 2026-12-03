import fs from "node:fs/promises";
import { performance } from "perf_hooks";
import { createCanvas } from "@napi-rs/canvas";
import sharp from "sharp";

function createTestImage(width = 800, height = 300): Buffer {
  const c = createCanvas(width, height);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#0f172a";
  ctx.font = "20px sans-serif";
  for (let i = 0; i < 6; i++) {
    ctx.fillText(`Thread benchmark test line ${i + 1}: Testing ONNX thread configurations.`, 30, 45 + i * 40);
  }
  return c.toBuffer("image/png");
}

async function evalThreads(name: string, onnxOptions: Record<string, unknown>) {
  const [commonMod, splitMod, modelsMod, ortMod] = await Promise.all([
    import("@gutenye/ocr-common"),
    import("@gutenye/ocr-common/splitIntoLineImages"),
    import("@gutenye/ocr-models/node"),
    import("onnxruntime-node"),
  ]);

  const BaseOcr = (commonMod.default ?? commonMod) as any;
  const { FileUtilsBase, ImageRawBase, registerBackend } = commonMod;
  const splitIntoLineImages = splitMod.splitIntoLineImages;
  const defaultModels = (modelsMod as any).default ?? modelsMod;

  class SingleSharpFileUtils extends FileUtilsBase {
    static async read(filePath: string) {
      return fs.readFile(filePath, "utf8");
    }
  }

  class SingleSharpImageRaw extends ImageRawBase {
    #sharpInstance: any;
    static async open(filePath: string) {
      const res = await sharp(filePath).ensureAlpha(1).raw().toBuffer({ resolveWithObject: true });
      return new SingleSharpImageRaw({ data: res.data, width: res.info.width, height: res.info.height });
    }
    constructor(imageRawData: any) {
      super(imageRawData);
      this.#sharpInstance = sharp(imageRawData.data, {
        raw: { width: imageRawData.width, height: imageRawData.height, channels: 4 },
      });
    }
    async resize(size: any) {
      const res = await this.#sharpInstance
        .clone()
        .resize({ width: size.width, height: size.height, fit: size.fit ?? "contain" })
        .raw()
        .toBuffer({ resolveWithObject: true });
      this.data = res.data;
      this.width = res.info.width;
      this.height = res.info.height;
      this.#sharpInstance = sharp(res.data, {
        raw: { width: res.info.width, height: res.info.height, channels: 4 },
      });
      return this;
    }
  }

  registerBackend({
    FileUtils: SingleSharpFileUtils as any,
    ImageRaw: SingleSharpImageRaw as any,
    InferenceSession: ortMod.InferenceSession as any,
    splitIntoLineImages,
    defaultModels: defaultModels as any,
  });

  const ocr = await BaseOcr.create({ onnxOptions });
  const imgBuf = createTestImage();
  const raw = await sharp(imgBuf).ensureAlpha(1).raw().toBuffer({ resolveWithObject: true });
  const payload = { data: raw.data, width: raw.info.width, height: raw.info.height };

  // Warmup
  await ocr.detect(payload);

  const runs: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    await ocr.detect(payload);
    runs.push(performance.now() - t0);
  }
  const avgMs = Math.round(runs.reduce((a, b) => a + b, 0) / runs.length);
  const m = process.memoryUsage();
  console.log(
    `  ${name.padEnd(30)} | Avg: ${String(avgMs).padStart(4)}ms | RSS: ${String(Math.round(m.rss / 1024 / 1024)).padStart(4)} MB | Heap: ${String(Math.round(m.heapUsed / 1024 / 1024)).padStart(3)} MB`
  );
  return { name, avgMs, rss: Math.round(m.rss / 1024 / 1024) };
}

async function main() {
  console.log("=".repeat(75));
  console.log("ONNX Runtime Threading & Arena Options Benchmark");
  console.log("=".repeat(75));

  await evalThreads("Default (Unset Threads)", {});
  await evalThreads("intraOp=1, interOp=1", { intraOpNumThreads: 1, interOpNumThreads: 1 });
  await evalThreads("intraOp=2, interOp=1", { intraOpNumThreads: 2, interOpNumThreads: 1 });
  await evalThreads("intraOp=1, arena=false", { intraOpNumThreads: 1, interOpNumThreads: 1, enableCpuMemArena: false });
}

main().catch(console.error);
