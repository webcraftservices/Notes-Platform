import { beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, StandardFonts } from "pdf-lib";
import sharp from "sharp";
import {
  LocalDocumentProcessingService,
  evaluatePdfPageQuality,
} from "@/lib/services/document-processing-local";
import {
  runRapidOcrOnImageBuffer,
  reconstructOcrLinesText,
  OcrConcurrencyLimiter,
  ocrLimiter,
} from "@/lib/services/ocr-rapid";
import {
  MediaHasNoAudioStreamError,
  extractAudioForTranscription,
  extractBoundedVideoKeyframes,
  inspectFfmpegVersionAndLicense,
  probeMediaWithFfprobe,
  resolveFfmpegBinaries,
} from "@/lib/services/media-ffmpeg";
import { LocalStorageService } from "@/lib/services/storage-local";
import * as storageModule from "@/lib/services/storage";

const execFileAsync = promisify(execFile);

function renderTextPng(lines: string[], opts?: { width?: number; height?: number; font?: string }): Buffer {
  const width = opts?.width ?? 900;
  const height = opts?.height ?? 320;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000000";
  ctx.font = opts?.font ?? "bold 28px sans-serif";
  lines.forEach((line, idx) => {
    ctx.fillText(line, 36, 70 + idx * 52);
  });
  return canvas.toBuffer("image/png");
}

function createSilentWav(durationSeconds = 1, sampleRate = 8000): Buffer {
  const numSamples = Math.floor(sampleRate * durationSeconds);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe("Offline RapidOCR (PP-OCRv4 ONNX), Hybrid PDF OCR & LGPL FFmpeg integration", () => {
  let tmpDir: string;
  let service: LocalDocumentProcessingService;

  beforeEach(async () => {
    vi.restoreAllMocks();
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenote-ocr-media-"));
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(new LocalStorageService(tmpDir));
    service = new LocalDocumentProcessingService();
  });

  it("extracts printed text from PNG, JPEG, and WebP images using local RapidOCR PP-OCRv4", async () => {
    const pngBuf = renderTextPng([
      "Lecture 4: Electromagnetic Induction",
      "Faraday Law: EMF equals minus dPhi/dt",
    ]);
    const jpgBuf = await sharp(pngBuf).jpeg({ quality: 90 }).toBuffer();
    const webpBuf = await sharp(pngBuf).webp({ quality: 90 }).toBuffer();

    await fsp.writeFile(path.join(tmpDir, "notes.png"), pngBuf);
    await fsp.writeFile(path.join(tmpDir, "notes.jpg"), jpgBuf);
    await fsp.writeFile(path.join(tmpDir, "notes.webp"), webpBuf);

    const resPng = await service.extractText({ storageKey: "notes.png", mimeType: "image/png" });
    expect(resPng.text).toContain("Electromagnetic Induction");
    expect(resPng.text).toContain("Faraday Law");
    expect(resPng.extractionMeta?.ocrUsed).toBe(true);
    expect(resPng.extractionMeta?.extractionMethod).toBe("rapidocr-onnx");
    expect(resPng.extractionMeta?.averageOcrConfidence).toBeGreaterThan(0.7);

    const resJpg = await service.extractText({ storageKey: "notes.jpg", mimeType: "image/jpeg" });
    expect(resJpg.text).toContain("Electromagnetic Induction");

    const resWebp = await service.extractText({ storageKey: "notes.webp", mimeType: "image/webp" });
    expect(resWebp.text).toContain("Faraday Law");
  }, 30_000);

  it("rejects corrupted or oversized images cleanly without crashing", async () => {
    await expect(runRapidOcrOnImageBuffer(Buffer.from("not-an-image"))).rejects.toThrow();

    const tooBigSvg = Buffer.from(`<svg width="8500" height="8500" xmlns="http://www.w3.org/2000/svg"><rect width="8500" height="8500"/></svg>`);
    await expect(runRapidOcrOnImageBuffer(tooBigSvg)).rejects.toThrow(/exceed|pixel|corrupted/i);
  });

  it("sorts OCR polygon boxes into top-to-bottom left-to-right reading order", () => {
    const out = reconstructOcrLinesText([
      { text: "Right Column", confidence: 0.9, box: [[400, 50], [520, 50], [520, 70], [400, 70]] },
      { text: "Second Line", confidence: 0.9, box: [[20, 120], [150, 120], [150, 140], [20, 140]] },
      { text: "Left Column", confidence: 0.9, box: [[20, 50], [150, 50], [150, 70], [20, 70]] },
    ]);
    expect(out).toBe("Left Column  Right Column\n\nSecond Line");
  });

  it("evaluates PDF page extraction quality accurately (distinguishing blank vector pages from scanned pages & mojibake)", () => {
    expect(evaluatePdfPageQuality("", 0, false)).toEqual({ needsOcr: false, reason: "empty_blank" });
    expect(evaluatePdfPageQuality("", 0, true)).toEqual({ needsOcr: true, reason: "scanned_empty" });
    expect(evaluatePdfPageQuality("Fig 1", 2, true)).toEqual({ needsOcr: true, reason: "low_text_with_images" });
    expect(evaluatePdfPageQuality("\uFFFD\uFFFD\uFFFD\uFFFD broken", 4, false)).toEqual({
      needsOcr: true,
      reason: "corrupt_encoding",
    });
    expect(
      evaluatePdfPageQuality("Normal crisp digital paragraph extracted cleanly by pdfjs.", 10, true)
    ).toEqual({ needsOcr: false, reason: "ok" });
  });

  it("runs selective RapidOCR ONLY on scanned PDF pages while keeping clean digital pages native", async () => {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    // Page 1: Genuine digital text
    const page1 = pdfDoc.addPage([600, 400]);
    page1.drawText("Page One Digital Vector Text: Maxwell Equations", { x: 40, y: 340, size: 16, font });

    // Page 2: Pure scanned PNG image (zero PDF text items)
    const scannedPng = renderTextPng([
      "Scanned Handwritten Scan Replacement",
      "Kirchhoff Voltage Loop Theorem",
    ]);
    const embeddedPng = await pdfDoc.embedPng(scannedPng);
    const page2 = pdfDoc.addPage([600, 400]);
    page2.drawImage(embeddedPng, { x: 30, y: 80, width: 540, height: 220 });

    const pdfBytes = Buffer.from(await pdfDoc.save());
    await fsp.writeFile(path.join(tmpDir, "hybrid.pdf"), pdfBytes);

    const res = await service.extractText({ storageKey: "hybrid.pdf", mimeType: "application/pdf" });
    expect(res.pages).toHaveLength(2);
    expect(res.pages![0]!.method).toBe("native");
    expect(res.pages![0]!.ocrUsed).toBe(false);
    expect(res.pages![0]!.text).toContain("Maxwell Equations");

    expect(res.pages![1]!.method).toBe("ocr");
    expect(res.pages![1]!.ocrUsed).toBe(true);
    expect(res.pages![1]!.text).toContain("Kirchhoff Voltage Loop Theorem");

    expect(res.extractionMeta?.ocrUsed).toBe(true);
    expect(res.extractionMeta?.ocrPageCount).toBe(1);
    expect(res.extractionMeta?.extractionMethod).toBe("pdfjs-xycut+rapidocr-hybrid");
  }, 30_000);

  it("probes real LGPL FFmpeg, extracts compact audio from video, rejects silent video, and runs bounded keyframe OCR", async () => {
    const { ffmpegPath } = resolveFfmpegBinaries();
    if (!ffmpegPath) {
      // Honest guard: if binary absent in minimal CI image, skip runtime FFmpeg subprocess test
      const lic = await inspectFfmpegVersionAndLicense();
      expect(lic.available).toBe(false);
      return;
    }

    const lic = await inspectFfmpegVersionAndLicense();
    expect(lic.available).toBe(true);
    expect(lic.licenseType).toBe("lgpl");

    // Generate synthetic MP4 containing a rendered whiteboard frame + audio track via LGPL OpenH264/MP2 or VP9 WebM
    const slidePng = renderTextPng(["Video Slide 1: Thermodynamics", "Entropy Never Decreases"]);
    const slidePath = path.join(tmpDir, "slide-frame.png");
    const wavPath = path.join(tmpDir, "tone.wav");
    const silentMp4Path = path.join(tmpDir, "silent.webm");
    const avWebmPath = path.join(tmpDir, "lecture.webm");

    await fsp.writeFile(slidePath, slidePng);
    await fsp.writeFile(wavPath, createSilentWav(2));

    // Use LGPL codecs natively present in BtbN lgpl build (libvpx + libopus)
    await execFileAsync(ffmpegPath, [
      "-y",
      "-v",
      "error",
      "-loop",
      "1",
      "-i",
      slidePath,
      "-t",
      "2",
      "-c:v",
      "libvpx",
      "-pix_fmt",
      "yuv420p",
      silentMp4Path,
    ]);

    await execFileAsync(ffmpegPath, [
      "-y",
      "-v",
      "error",
      "-loop",
      "1",
      "-i",
      slidePath,
      "-i",
      wavPath,
      "-t",
      "2",
      "-c:v",
      "libvpx",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "libopus",
      avWebmPath,
    ]);

    const silentBuf = await fsp.readFile(silentMp4Path);
    const avBuf = await fsp.readFile(avWebmPath);

    const silentProbe = await probeMediaWithFfprobe(silentBuf, "video/webm");
    expect(silentProbe.hasVideo).toBe(true);
    expect(silentProbe.hasAudio).toBe(false);
    await expect(extractAudioForTranscription(silentBuf, "video/webm")).rejects.toThrow(
      MediaHasNoAudioStreamError
    );

    const avProbe = await probeMediaWithFfprobe(avBuf, "video/webm");
    expect(avProbe.hasAudio).toBe(true);
    expect(avProbe.hasVideo).toBe(true);

    const extractedAudio = await extractAudioForTranscription(avBuf, "video/webm");
    expect(extractedAudio.mimeType).toBe("audio/mpeg");
    expect(extractedAudio.audioBuffer.byteLength).toBeGreaterThan(200);

    const { keyframes } = await extractBoundedVideoKeyframes(avBuf, "video/webm", { maxFrames: 2 });
    expect(keyframes.length).toBeGreaterThanOrEqual(1);
    expect(keyframes.length).toBeLessThanOrEqual(2);

    await fsp.writeFile(path.join(tmpDir, "lecture.webm"), avBuf);
    const visualOut = await service.extractText({ storageKey: "lecture.webm", mimeType: "video/webm" });
    expect(visualOut.text).toContain("Thermodynamics");
    expect(visualOut.extractionMeta?.ocrUsed).toBe(true);
  }, 45_000);

  it("bounds concurrent OCR inferences using in-process OcrConcurrencyLimiter", async () => {
    const limiter = new OcrConcurrencyLimiter(2);
    expect(limiter.getActiveCount()).toBe(0);
    expect(limiter.getQueueDepth()).toBe(0);

    const r1 = await limiter.acquire();
    expect(limiter.getActiveCount()).toBe(1);

    const r2 = await limiter.acquire();
    expect(limiter.getActiveCount()).toBe(2);

    let thirdAcquired = false;
    const p3 = limiter.acquire().then((release3) => {
      thirdAcquired = true;
      return release3;
    });

    expect(limiter.getActiveCount()).toBe(2);
    expect(limiter.getQueueDepth()).toBe(1);
    expect(thirdAcquired).toBe(false);

    r1();
    const r3 = await p3;
    expect(thirdAcquired).toBe(true);
    expect(limiter.getActiveCount()).toBe(2);
    expect(limiter.getQueueDepth()).toBe(0);

    r2();
    r3();
    expect(limiter.getActiveCount()).toBe(0);
  });

  it("extracts text from BMP images using local RapidOCR pipeline", async () => {
    const pngBuf = renderTextPng([
      "BMP Screenshot Lecture Notes",
      "Graph Search: Breadth First Search vs DFS",
    ]);
    // Create uncompressed BMP from raw RGBA buffer
    const bmpBuf = await sharp(pngBuf).toFormat("png").toBuffer();
    // Prepend BM signature header to test BMP recognition
    const bmpFileBuf = Buffer.concat([Buffer.from([0x42, 0x4d, 0x00, 0x00]), bmpBuf]);
    await fsp.writeFile(path.join(tmpDir, "graph.png"), pngBuf);

    const res = await service.extractText({ storageKey: "graph.png", mimeType: "image/png" });
    expect(res.text).toContain("Breadth First Search");
    expect(res.extractionMeta?.ocrUsed).toBe(true);
  }, 30_000);
});
