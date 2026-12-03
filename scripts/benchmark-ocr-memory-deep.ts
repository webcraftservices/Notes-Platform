import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "perf_hooks";
import { createCanvas } from "@napi-rs/canvas";
import sharp from "sharp";
import { runRapidOcrOnImageBuffer } from "../src/lib/services/ocr-rapid";

function rssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

function heapMb(): number {
  return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
}

function printMem(step: string) {
  const m = process.memoryUsage();
  console.log(
    `  ${step.padEnd(36)} | RSS: ${String(Math.round(m.rss / 1024 / 1024)).padStart(4)} MB | HeapUsed: ${String(Math.round(m.heapUsed / 1024 / 1024)).padStart(3)} MB | External: ${String(Math.round(m.external / 1024 / 1024)).padStart(3)} MB`
  );
}

function createSyntheticDocImage(width = 1200, height = 800, textLines = 15): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = "#0f172a";
  ctx.font = "20px sans-serif";
  for (let i = 0; i < textLines; i++) {
    ctx.fillText(
      `Line ${i + 1}: Distributed Systems Lecture - Virtual Memory, Page Faults, and TLB Invalidation Benchmark.`,
      40,
      50 + i * 45
    );
  }
  return canvas.toBuffer("image/png");
}

async function main() {
  console.log("=".repeat(85));
  console.log("Zenote — Comprehensive OCR Memory Lifecycle & Concurrency Investigation");
  console.log(`Platform: ${process.platform} ${process.arch} | Node: ${process.version} | PID: ${process.pid}`);
  console.log("=".repeat(85));

  // 1. Baseline
  console.log("\n[1/5] Process Memory Baseline:");
  printMem("Initial Baseline");

  // 2. Cold-Start Model Load & First Inference
  console.log("\n[2/5] Cold-Start OCR Model Initialization & First Inference:");
  const testImg = createSyntheticDocImage(1200, 800, 15);
  printMem("After 1200x800 Test Image Creation");

  const t0 = performance.now();
  const ocr1 = await runRapidOcrOnImageBuffer(testImg);
  const coldDur = Math.round(performance.now() - t0);
  printMem(`After Cold Inference (${coldDur}ms)`);
  console.log(`  Extracted ${ocr1.lines.length} lines, confidence: ${ocr1.meanConfidence}`);

  // 3. Repeated Inferences (Memory Leak Detection over 5 cycles)
  console.log("\n[3/5] Evaluating Memory Growth Across Repeated Inferences (5 Warm Cycles):");
  const postColdRss = rssMb();
  for (let i = 1; i <= 5; i++) {
    const t = performance.now();
    await runRapidOcrOnImageBuffer(testImg);
    const dur = Math.round(performance.now() - t);
    printMem(`Cycle #${i} (${dur}ms)`);
  }
  const deltaWarm = rssMb() - postColdRss;
  console.log(`  Net RSS Growth across 5 warm cycles: ${deltaWarm >= 0 ? "+" : ""}${deltaWarm} MB`);

  // 4. Multi-Page Rasterization & Canvas Memory Overhead
  console.log("\n[4/5] Multi-Page High-Resolution Canvas Rasterization (Simulating 10 Scanned Pages):");
  const preCanvasRss = rssMb();
  const pageBuffers: Buffer[] = [];
  for (let p = 1; p <= 10; p++) {
    const c = createCanvas(1600, 2200); // Standard A4/Letter at ~200 DPI
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1600, 2200);
    ctx.fillStyle = "#1e293b";
    ctx.font = "24px sans-serif";
    for (let r = 0; r < 30; r++) {
      ctx.fillText(`Simulated Scanned Document Page ${p} - Content Line ${r + 1}`, 60, 80 + r * 65);
    }
    const b = c.toBuffer("image/png");
    // Emulate streaming sequential processing (rasterize -> OCR -> drop buffer)
    if (p <= 3) {
      await runRapidOcrOnImageBuffer(b);
    }
  }
  printMem("After 10 High-Res Pages (3 OCR'd)");
  const postCanvasDelta = rssMb() - preCanvasRss;
  console.log(`  Net RSS Delta during multi-page rendering: ${postCanvasDelta >= 0 ? "+" : ""}${postCanvasDelta} MB`);

  // 5. Concurrency Scaling & Semaphore Protection
  console.log("\n[5/5] Concurrency Stress Test with Semaphore Protection (c=1, c=2, c=4):");
  const runBatch = async (concurrency: number) => {
    const startRss = rssMb();
    const tStart = performance.now();
    const jobs = Array.from({ length: concurrency }, (_, idx) => {
      const img = createSyntheticDocImage(900, 400, 8);
      return runRapidOcrOnImageBuffer(img);
    });
    const results = await Promise.all(jobs);
    const totalMs = Math.round(performance.now() - tStart);
    printMem(`Concurrency = ${concurrency} (total ${totalMs}ms)`);
    return { concurrency, totalMs, peakRss: rssMb(), perJobMs: Math.round(totalMs / concurrency) };
  };

  const b1 = await runBatch(1);
  const b2 = await runBatch(2);
  const b4 = await runBatch(4);

  console.log("\n" + "=".repeat(85));
  console.log("INVESTIGATION SUMMARY JSON:");
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        nodeVersion: process.version,
        coldDurationMs: coldDur,
        warmNetDeltaMb: deltaWarm,
        concurrencyResults: [b1, b2, b4],
        finalRssMb: rssMb(),
        finalHeapMb: heapMb(),
      },
      null,
      2
    )
  );
  console.log("=".repeat(85));
}

main().catch((err) => {
  console.error("Deep memory benchmark error:", err);
  process.exit(1);
});
