#!/usr/bin/env node
/**
 * R3 / R6 Warm Local API Latency & Interactive Navigation Benchmark (`scripts/bench-r3.mjs`)
 *
 * Targets:
 *   - Routine API requests (warm local, excluding external providers): median < 300ms, p95 < 800ms
 *   - Interactive route navigation responsiveness: ~1000ms
 *
 * Usage:
 *   node scripts/bench-r3.mjs [--base-url http://127.0.0.1:3000] [--iterations 25] [--warmup 3] [--no-browser]
 */

import { performance } from "node:perf_hooks";
import nextAuthJwtPkg from "next-auth/jwt";
import prismaPkg from "@prisma/client";
import { chromium } from "@playwright/test";

const { encode } = nextAuthJwtPkg;
const { PrismaClient } = prismaPkg;

const DEFAULT_BASE_URL = "http://127.0.0.1:3000";
const DEFAULT_SECRET =
  process.env.NEXTAUTH_SECRET || "zenote-development-auth-secret-key-32-chars-minimum!";

function parseArgs(argv) {
  const opts = {
    baseUrl: (process.env.PLAYWRIGHT_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, ""),
    iterations: 25,
    warmup: 3,
    browserIterations: 5,
    noBrowser: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i].replace(/\/$/, "");
    else if (a === "--iterations" && argv[i + 1]) opts.iterations = Math.max(5, Number(argv[++i]) || 25);
    else if (a === "--warmup" && argv[i + 1]) opts.warmup = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--browser-iterations" && argv[i + 1]) opts.browserIterations = Math.max(2, Number(argv[++i]) || 5);
    else if (a === "--no-browser") opts.noBrowser = true;
  }
  return opts;
}

function assertLocalTarget(baseUrl) {
  const url = new URL(baseUrl);
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
    throw new Error(`Refusing benchmark against non-local host: ${url.hostname}`);
  }
  const dbUrl = (process.env.DATABASE_URL || "").toLowerCase();
  if (dbUrl.includes(".neon.tech") || dbUrl.includes("neondb")) {
    throw new Error("Refusing benchmark when DATABASE_URL targets remote Neon DB.");
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0] ?? 0,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

async function resolveDemoAuthCookie() {
  const db = new PrismaClient();
  try {
    let user = await db.user.findFirst({
      where: {
        email: { equals: "demo@example.com", mode: "insensitive" },
        deletedAt: null,
        workspaces: { some: { workspace: { deletedAt: null } } },
      },
      select: { id: true, email: true, name: true },
    });
    if (!user) {
      user = await db.user.findFirst({
        where: {
          deletedAt: null,
          workspaces: { some: { workspace: { deletedAt: null } } },
        },
        orderBy: { createdAt: "asc" },
        select: { id: true, email: true, name: true },
      });
    }
    if (!user) {
      throw new Error("No active seeded user found in local DB. Run `npm run db:seed` first.");
    }
    const now = Math.floor(Date.now() / 1000);
    const token = await encode({
      token: {
        sub: user.id,
        email: user.email || "demo@example.com",
        name: user.name || "Demo User",
        iat: now,
        exp: now + 86400,
      },
      secret: DEFAULT_SECRET,
    });
    return { user, cookieHeader: `next-auth.session-token=${token}`, token };
  } finally {
    await db.$disconnect();
  }
}

async function discoverSeededTopicId(baseUrl, cookieHeader) {
  const subRes = await fetch(`${baseUrl}/api/subjects`, { headers: { Cookie: cookieHeader } });
  if (!subRes.ok) return null;
  const { subjects } = await subRes.json();
  for (const s of subjects ?? []) {
    const chapRes = await fetch(`${baseUrl}/api/subjects/${s.id}/chapters`, {
      headers: { Cookie: cookieHeader },
    });
    if (!chapRes.ok) continue;
    const { chapters } = await chapRes.json();
    for (const c of chapters ?? []) {
      const topRes = await fetch(`${baseUrl}/api/chapters/${c.id}/topics`, {
        headers: { Cookie: cookieHeader },
      });
      if (!topRes.ok) continue;
      const { topics } = await topRes.json();
      if (topics?.[0]?.id) {
        return { subjectId: s.id, chapterId: c.id, topicId: topics[0].id };
      }
    }
  }
  return null;
}

async function measureApiEndpoint(baseUrl, cookieHeader, target, warmup, iterations) {
  const headers = { Cookie: cookieHeader, ...(target.headers || {}) };
  const doFetch = async () => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}${target.path}`, {
      method: target.method || "GET",
      headers,
      body: target.body ? JSON.stringify(target.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    await res.arrayBuffer();
    const dt = performance.now() - t0;
    return { status: res.status, dt };
  };

  for (let i = 0; i < warmup; i++) {
    await doFetch();
  }

  const samples = [];
  const statuses = new Set();
  for (let i = 0; i < iterations; i++) {
    const { status, dt } = await doFetch();
    statuses.add(status);
    if (status >= 400) {
      throw new Error(`Endpoint ${target.method || "GET"} ${target.path} returned HTTP ${status}`);
    }
    samples.push(dt);
  }

  return {
    name: `${target.method || "GET"} ${target.path}`,
    statuses: Array.from(statuses).join(","),
    ...summarize(samples),
  };
}

async function measureBrowserNavigations(baseUrl, token, routes, warmup, iterations) {
  const browser = await chromium.launch({ headless: true });
  try {
    const parsedUrl = new URL(baseUrl);
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: "next-auth.session-token",
        value: token,
        domain: parsedUrl.hostname,
        path: "/",
        httpOnly: true,
        secure: parsedUrl.protocol === "https:",
        sameSite: "Lax",
      },
    ]);
    const page = await context.newPage();

    // Warmup initial shell + app chunks
    await page.goto(`${baseUrl}/home`, { waitUntil: "domcontentloaded" });
    await page.locator("main").waitFor({ state: "visible" });

    const results = [];
    for (const route of routes) {
      for (let w = 0; w < Math.min(2, warmup); w++) {
        await page.goto(`${baseUrl}${route}`, { waitUntil: "domcontentloaded" });
        await page.locator("main").waitFor({ state: "visible" });
      }
      const samples = [];
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        await page.goto(`${baseUrl}${route}`, { waitUntil: "domcontentloaded" });
        await page.locator("main").waitFor({ state: "visible" });
        samples.push(performance.now() - t0);
      }
      results.push({ route, ...summarize(samples) });
    }
    return results;
  } finally {
    await browser.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  assertLocalTarget(opts.baseUrl);
  const { user, cookieHeader, token } = await resolveDemoAuthCookie();
  const seeded = await discoverSeededTopicId(opts.baseUrl, cookieHeader);

  const apiTargets = [
    { path: "/api/health" },
    { path: "/api/subjects" },
    { path: "/api/materials" },
    { path: "/api/search?q=Thermodynamics&mode=lexical" },
    { path: "/api/notifications?unread=true" },
    { path: "/api/integrations/google/status" },
    { path: "/api/billing/subscription" },
    { path: "/api/progress" },
    { path: "/api/groups" },
    { path: "/api/flashcards/due" },
    { path: "/api/ai/conversations" },
    {
      method: "PATCH",
      path: "/api/profile",
      headers: { "Content-Type": "application/json" },
      body: {},
    },
  ];
  if (seeded?.topicId) {
    apiTargets.push({ path: `/api/topics/${seeded.topicId}/note` });
  }

  console.log(`Benchmarking ${opts.baseUrl} as ${user.email} (${opts.warmup} warmup, ${opts.iterations} measured)...\n`);

  const apiResults = [];
  for (const t of apiTargets) {
    apiResults.push(await measureApiEndpoint(opts.baseUrl, cookieHeader, t, opts.warmup, opts.iterations));
  }

  console.log("### R3 Warm Local API Latency (Target: Median < 300ms, p95 < 800ms)\n");
  console.log("| Endpoint | Status | Min (ms) | Median (ms) | p95 (ms) | Max (ms) | R3 Gate |");
  console.log("|---|---:|---:|---:|---:|---:|:---:|");
  let apiFailures = 0;
  for (const r of apiResults) {
    const pass = r.median < 300 && r.p95 < 800;
    if (!pass) apiFailures++;
    console.log(
      `| \`${r.name}\` | ${r.statuses} | ${r.min.toFixed(1)} | ${r.median.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.max.toFixed(1)} | ${pass ? "PASS" : "FAIL"} |`
    );
  }

  if (!opts.noBrowser) {
    const navRoutes = ["/home", "/subjects", "/materials", "/search", "/groups", "/flashcards", "/quizzes", "/settings"];
    if (seeded) {
      navRoutes.push(`/subjects/${seeded.subjectId}/chapters/${seeded.chapterId}/topics/${seeded.topicId}`);
    }
    const navResults = await measureBrowserNavigations(
      opts.baseUrl,
      token,
      navRoutes,
      opts.warmup,
      opts.browserIterations
    );

    console.log("\n### R3 Interactive Route Navigation Latency (Target: ~1000ms)\n");
    console.log("| Route | Min (ms) | Median (ms) | p95 (ms) | Max (ms) | Target (~1000ms) |");
    console.log("|---|---:|---:|---:|---:|:---:|");
    for (const r of navResults) {
      const pass = r.median <= 1200;
      console.log(
        `| \`${r.route}\` | ${r.min.toFixed(1)} | ${r.median.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.max.toFixed(1)} | ${pass ? "PASS" : "WARN"} |`
      );
    }
  }

  if (apiFailures > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[bench-r3] FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
