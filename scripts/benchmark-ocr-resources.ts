/**
 * Phase C — Comprehensive OCR Resource Usage, Memory & Concurrency Benchmark
 * Evaluates:
 * 1. Cold vs Warm RSS memory evolution
 * 2. Memory growth across 10 repeated inferences (leak detection)
 * 3. PDF page rasterization memory footprint
 * 4. Concurrency behavior under simultaneous requests (1, 2, 4 concurrent jobs)
 */
import { performance } from "perf_hooks";
import { createCanvas } from "@napi-rs/canvas";
import { runRapidOcrOnImageBuffer } from "../src/lib/services/ocr-rapid";

function rssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

function heapUsedMb(): number {
  return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
}

function createTestImage(width = 1000, height = 500): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#1e293b";
  ctx.font = "22px sans-serif";
  for (let i = 0; i < 10; i++) {
    ctx.fillText(`Zenote Lecture Memory Benchmark Line #${i + 1}: Testing ONNX runtime memory stability.`, 40, 45 + i * 40);
  }
  return canvas.toBuffer("image/png");
}

async function main() {
  console.log("=".repeat(75));
  console.log("Zenote Phase C — OCR Resource Usage, Memory & Concurrency Benchmark");
  console.log(`Node: ${process.version} | Platform: ${process.platform} | PID: ${process.pid}`);
  console.log("=".repeat(75));

  const memoryProfile: Record<string, unknown> = {};

  // 1. Initial State
  const initialRss = rssMb();
  const initialHeap = heapUsedMb();
  console.log(`\n[1/4] Baseline Memory:`);
  console.log(`  Initial RSS: ${initialRss} MB | Initial Heap: ${initialHeap} MB`);
  memoryProfile.initial = { rssMb: initialRss, heapMb: initialHeap };

  // 2. Cold vs Warm Inference & Repeated Load
  console.log(`\n[2/4] Testing Cold-Start vs Warm Repeated Inference Memory Growth (10 cycles)...`);
  const samplePng = createTestImage(900, 400);

  const tCold = performance.now();
  await runRapidOcrOnImageBuffer(samplePng);
  const coldLatency = performance.now() - tCold;
  const postColdRss = rssMb();
  const postColdHeap = heapUsedMb();

  console.log(`  ✓ Cold Inference: ${coldLatency.toFixed(0)}ms | RSS: ${postColdRss} MB (delta: +${postColdRss - initialRss} MB) | Heap: ${postColdHeap} MB`);
  memoryProfile.postCold = { latencyMs: Math.round(coldLatency), rssMb: postColdRss, heapMb: postColdHeap };

  const warmLatencies: number[] = [];
  const rssReadings: number[] = [postColdRss];

  for (let i = 1; i <= 10; i++) {
    const t0 = performance.now();
    await runRapidOcrOnImageBuffer(samplePng);
    const dur = performance.now() - t0;
    warmLatencies.push(dur);
    const currentRss = rssMb();
    rssReadings.push(currentRss);
    if (i % 2 === 0 || i === 10) {
      console.log(`  Iteration #${String(i).padStart(2, "0")}: ${dur.toFixed(0)}ms | RSS: ${currentRss} MB | Heap: ${heapUsedMb()} MB`);
    }
  }

  const avgWarmLatency = Math.round(warmLatencies.reduce((a, b) => a + b, 0) / warmLatencies.length);
  const memoryGrowth = rssReadings[rssReadings.length - 1]! - postColdRss;
  console.log(`  ✓ Avg Warm Latency: ${avgWarmLatency}ms`);
  console.log(`  ✓ Net RSS Growth over 10 Warm Runs: ${memoryGrowth >= 0 ? "+" : ""}${memoryGrowth} MB`);
  memoryProfile.repeatedRuns = {
    avgWarmMs: avgWarmLatency,
    netGrowthMb: memoryGrowth,
    peakRssMb: Math.max(...rssReadings),
  };

  // 3. Large Canvas & PDF Rasterization Overhead
  console.log(`\n[3/4] Measuring High-Resolution Canvas Rasterization Overhead...`);
  const preCanvasRss = rssMb();
  const canvasLatencies: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const c = createCanvas(1600, 2400);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1600, 2400);
    ctx.fillStyle = "#000000";
    ctx.font = "24px sans-serif";
    for (let r = 0; r < 40; r++) {
      ctx.fillText(`High-Res Academic Document Scan Page Simulation Line ${r + 1}`, 60, 80 + r * 55);
    }
    const buf = c.toBuffer("image/png");
    canvasLatencies.push(performance.now() - t0);
  }
  const postCanvasRss = rssMb();
  console.log(`  ✓ 1600x2400 Canvas (5 iterations): avg ${Math.round(canvasLatencies.reduce((a, b) => a + b, 0) / 5)}ms`);
  console.log(`  ✓ RSS after Canvas Rasterization: ${postCanvasRss} MB (delta: +${postCanvasRss - preCanvasRss} MB)`);
  memoryProfile.rasterization = {
    avgMs: Math.round(canvasLatencies.reduce((a, b) => a + b, 0) / 5),
    rssDeltaMb: postCanvasRss - preCanvasRss,
  };

  // 4. Concurrency Stress Test (Simultaneous OCR jobs)
  console.log(`\n[4/4] Testing Safe Concurrency Scaling (1 vs 2 vs 4 simultaneous OCR jobs)...`);
  const testConcurrency = async (concurrency: number) => {
    const startRss = rssMb();
    const t0 = performance.now();
    const tasks = Array.from({ length: concurrency }, (_, idx) => {
      const taskImg = createTestImage(800, 300);
      return runRapidOcrOnImageBuffer(taskImg);
    });
    const results = await Promise.all(tasks);
    const totalMs = Math.round(performance.now() - t0);
    const endRss = rssMb();
    console.log(`  • Concurrency = ${concurrency}: total ${totalMs}ms (${Math.round(totalMs / concurrency)}ms/job) | Peak RSS: ${endRss} MB | Delta: +${endRss - startRss} MB | All ${results.length} Succeeded`);
    return { concurrency, totalMs, endRss, perJobMs: Math.round(totalMs / concurrency) };
  };

  const c1 = await testConcurrency(1);
  const c2 = await testConcurrency(2);
  const c4 = await testConcurrency(4);

  memoryProfile.concurrency = { c1, c2, c4 };

  console.log("\n" + "=".repeat(75));
  console.log("RESOURCE & MEMORY BENCHMARK SUMMARY JSON:");
  console.log(JSON.stringify(memoryProfile, null, 2));
  console.log(`Final Process RSS: ${rssMb()} MB`);
  console.log("=".repeat(75));
}

main().catch((err) => {
  console.error("Resource benchmark error:", err);
  process.exit(1);
});
