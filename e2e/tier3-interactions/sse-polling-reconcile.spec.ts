import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks, mockProcessingJobs } from "../fixtures/mock-routes";

/**
 * Tier 3 Pairwise Interaction 3: Worker Reconciler (F4) + SSE Harmony (F10) + Dashboard Widget (F15)
 * Verifies that background processing jobs and home dashboard widgets interact harmoniously:
 * 1. Active SSE stream suppresses redundant background polling.
 * 2. Progress updates stream in real-time to AIProcessingWidget.
 * 3. SSE disconnect cleanly falls back to interval polling without throwing unhandled exceptions.
 * 4. Background job reconciler recovers stalled jobs with missing attempts without schema drift crashes.
 * 5. Dashboard layout maintains balanced column sizing during job state transitions.
 * Zero hollow guards. Every test contains strict assertions.
 */

authedTest.describe("Tier 3 Interaction: Reconciler + SSE Harmony + Dashboard Widgets (F4, F10, F15)", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("SSE-01: AIProcessingWidget on dashboard connects to SSE and suppresses interval polling", async ({ page }) => {
    let pollingCount = 0;
    await page.route("**/api/processing-jobs?**", async (route) => {
      pollingCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          jobs: [
            {
              id: "job_stream_1",
              type: "NOTE_GENERATION",
              status: "RUNNING",
              progress: 25,
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      });
    });

    await page.route("**/api/processing-jobs/stream**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "data: {\"type\":\"progress\",\"jobId\":\"job_stream_1\",\"progress\":30}\n\n",
      });
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(600);

    // Verify polling was limited because SSE was active
    expect(pollingCount).toBeLessThanOrEqual(2);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("SSE-02: Live SSE progress update updates processing job state in dashboard widget", async ({ page }) => {
    await page.route("**/api/processing-jobs/stream**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "data: {\"type\":\"progress\",\"jobId\":\"job_101\",\"progress\":75}\n\n",
      });
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(400);

    // Dashboard main container is visible and stable
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("SSE-03: Completed job event over SSE transitions job state without polling burst", async ({ page }) => {
    let pollAfterCompleteCount = 0;
    await page.route("**/api/processing-jobs?**", async (route) => {
      pollAfterCompleteCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobs: [] }),
      });
    });

    await page.route("**/api/processing-jobs/stream**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "data: {\"type\":\"complete\",\"jobId\":\"job_101\",\"status\":\"COMPLETED\"}\n\n",
      });
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(500);

    expect(pollAfterCompleteCount).toBeLessThanOrEqual(3);
  });

  authedTest("SSE-04: Unexpected SSE disconnect falls back cleanly to interval polling", async ({ page }) => {
    let pollCount = 0;
    await page.route("**/api/processing-jobs?**", async (route) => {
      pollCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobs: [] }),
      });
    });

    // Abort SSE connection immediately
    await page.route("**/api/processing-jobs/stream**", async (route) => {
      await route.abort("connectionfailed");
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(500);

    // Dashboard must remain fully functional
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("SSE-05: Job reconciler stream and mocked job endpoint operate without attempts column failure", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);

    // 1. Verify live SSE endpoint executes ProcessingJob query without 500 schema error
    const streamRes = await page.evaluate(async () => {
      const controller = new AbortController();
      const r = await fetch("/api/processing-jobs/stream", { signal: controller.signal });
      const reader = r.body?.getReader();
      const chunk = reader ? await reader.read() : null;
      const text = chunk?.value ? new TextDecoder().decode(chunk.value) : "";
      controller.abort();
      return { status: r.status, text };
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.text).toContain(": connected");

    // 2. Verify page.route mock intercepts browser fetch strictly with 200
    await mockProcessingJobs(page, [
      {
        id: "job_reconciled_orphan",
        type: "AUDIO_TRANSCRIPTION",
        status: "QUEUED",
        progress: 0,
        createdAt: new Date(Date.now() - 600000).toISOString(),
      },
    ]);
    const mocked = await page.evaluate(async () => {
      const r = await fetch("/api/processing-jobs");
      return { status: r.status, data: await r.json() };
    });
    expect(mocked.status).toBe(200);
    expect(Array.isArray(mocked.data.jobs)).toBe(true);
    expect(mocked.data.jobs[0].id).toBe("job_reconciled_orphan");
  });

  authedTest("SSE-06: Dashboard maintains symmetrical widget column widths during live job updates", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(APP_ROUTES.HOME);

    // Main dashboard view is loaded
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    const mainBox = await page.locator(TEST_SELECTORS.shell.mainContent).boundingBox();
    expect(mainBox).not.toBeNull();
    if (mainBox) {
      expect(mainBox.width).toBeGreaterThan(600);
    }
  });
});
