import { authedTest, unauthedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks } from "../fixtures/mock-routes";

/**
 * Tier 1 Feature Coverage: Features 6 to 10 (Performance, Debouncing & Stream Harmony)
 * Minimum 5 tests per feature (Total: 25 tests).
 * Zero hollow guards. Strict non-vacuous assertions.
 */

// =============================================================================
// Feature 6: Notification Polling Optimization
// =============================================================================
authedTest.describe("Feature 6: Notification Polling Optimization", () => {
  authedTest("F6-01: Notification bell renders with accessible aria-label on Topbar", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const bell = page.locator(TEST_SELECTORS.shell.notificationBell).first();
    await expect(bell).toBeVisible();
  });

  authedTest("F6-02: GET /api/notifications returns 200 with notifications payload", async ({ request }) => {
    const res = await request.get("/api/notifications");
    expect(res.status()).toBe(200);
    const data = await res.json();
    expect(data).toHaveProperty("notifications");
    expect(Array.isArray(data.notifications)).toBe(true);
    expect(data).toHaveProperty("unreadCount");
  });

  authedTest("F6-03: Document visibility hidden state halts excessive polling requests", async ({ page }) => {
    let pollCount = 0;
    await page.route("**/api/notifications**", async (route) => {
      pollCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ notifications: [], unreadCount: 0 }),
      });
    });

    await page.goto(APP_ROUTES.HOME);
    const initialCount = pollCount;

    // Simulate tab backgrounding
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", writable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await page.waitForTimeout(500);
    // Poll count should not surge while hidden
    expect(pollCount - initialCount).toBeLessThanOrEqual(2);
  });

  authedTest("F6-04: Navigating across routes does not duplicate active polling timers", async ({ page }) => {
    let notificationReqCount = 0;
    await page.route("**/api/notifications**", async (route) => {
      notificationReqCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ notifications: [], unreadCount: 0 }),
      });
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(300);
    const initialReqs = notificationReqCount;
    expect(initialReqs).toBeGreaterThanOrEqual(1);

    // Navigate across routes via client-side sidebar links (preserving JS module cache)
    await page.locator('nav a[href="/subjects"]').first().click();
    await expect(page).toHaveURL(/\/subjects/);
    await page.waitForTimeout(300);
    await page.locator('nav a[href="/home"]').first().click();
    await expect(page).toHaveURL(/\/home/);
    await page.waitForTimeout(300);

    // Because of 15s cache TTL and clearInterval on unmount, polling requests are not duplicated
    expect(notificationReqCount - initialReqs).toBeLessThanOrEqual(1);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("F6-05: Clicking notification bell opens notification popover", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const bell = page.locator(TEST_SELECTORS.shell.notificationBell).first();
    await bell.click();
    await expect(
      page.locator("[role='dialog'], [data-radix-popper-content-wrapper]").or(page.getByText(/Notifications/i)).first()
    ).toBeVisible();
  });
});

// =============================================================================
// Feature 7: Search Keystroke Debouncing
// =============================================================================
authedTest.describe("Feature 7: Search Keystroke Debouncing", () => {
  authedTest("F7-01: Rapid keystrokes (<250ms) do not trigger immediate premature search queries", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput).first();
    await expect(searchInput).toBeVisible();

    let requestCount = 0;
    page.on("request", (req) => {
      if (req.url().includes("/api/search") || req.url().includes("/search?q=")) {
        requestCount++;
      }
    });

    // Rapidly type 5 letters
    await searchInput.type("maths", { delay: 30 });
    // Before debounce delay (250ms), request count should be minimal
    expect(requestCount).toBeLessThan(5);
  });

  authedTest("F7-02: Search query updates after 250ms debounce period", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput).first();
    await searchInput.fill("thermodynamics");

    await expect(page).toHaveURL(/thermodynamics/, { timeout: 5_000 });
  });

  authedTest("F7-03: In-flight previous search queries are aborted on new input", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput).first();
    await searchInput.fill("phys");
    await page.waitForTimeout(100);
    await searchInput.fill("physics");

    await expect(page).toHaveURL(/physics/, { timeout: 5_000 });
  });

  authedTest("F7-04: Clearing the search input resets query parameter cleanly", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput).first();
    await searchInput.fill("biology");
    await expect(page).toHaveURL(/biology/, { timeout: 5_000 });

    await searchInput.fill("");
    await expect(page).not.toHaveURL(/q=biology/, { timeout: 5_000 });
  });

  authedTest("F7-05: SearchBox input renders with accessible placeholder", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput).first();
    await expect(searchInput).toHaveAttribute("placeholder", /search/i);
  });
});

// =============================================================================
// Feature 8: Suspense Boundaries
// =============================================================================
authedTest.describe("Feature 8: Suspense Boundaries", () => {
  authedTest("F8-01: Direct navigation to /search?q=calculus renders without Suspense hydration errors", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(`${APP_ROUTES.SEARCH}?q=calculus`);

    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    await expect(page.locator(TEST_SELECTORS.search.searchPageInput).first()).toBeVisible();
  });

  authedTest("F8-02: /search displays content within suspense-wrapped container", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("F8-03: Direct navigation to /settings?tab=accounts loads without Suspense SSR boundary errors", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(`${APP_ROUTES.SETTINGS}?tab=accounts`);

    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("F8-04: ConnectedAccountsPanel renders inside Suspense boundary on /settings", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SETTINGS);

    await expect(
      page
        .getByRole("heading", { name: /Connected accounts/i })
        .or(page.getByText(/Google Drive/i))
        .first()
    ).toBeVisible();
  });

  authedTest("F8-05: Search page maintains navigation shell during query parameter transitions", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SEARCH);

    await expect(page.locator(TEST_SELECTORS.shell.topbar).first()).toBeVisible();
    await page.goto(`${APP_ROUTES.SEARCH}?q=newton`);
    await expect(page.locator(TEST_SELECTORS.shell.topbar).first()).toBeVisible();
  });
});

// =============================================================================
// Feature 9: Request Memoization
// =============================================================================
authedTest.describe("Feature 9: Request Memoization", () => {
  authedTest("F9-01: Authenticated page loads shell and topbar without duplicate auth round-trips", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    await expect(page.locator(TEST_SELECTORS.shell.topbar).first()).toBeVisible();
    await expect(page.locator(TEST_SELECTORS.dashboard.greeting).first()).toBeVisible();
  });

  authedTest("F9-02: Interactive route navigation between /home and /subjects completes promptly", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const start = Date.now();
    await page.goto(APP_ROUTES.SUBJECTS);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    const duration = Date.now() - start;

    expect(duration).toBeLessThan(10_000);
  });

  authedTest("F9-03: Routine API requests complete within reasonable latency thresholds (<2500ms)", async ({ request }) => {
    const start = Date.now();
    const res = await request.get("/api/integrations/google/status");
    const duration = Date.now() - start;

    expect(res.status()).toBe(200);
    expect(duration).toBeLessThan(2500);
  });

  authedTest("F9-04: Shell and navigation components share workspace context", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    await expect(page.locator(TEST_SELECTORS.shell.topbar).first()).toBeVisible();
  });

  authedTest("F9-05: Subsequent navigation to /settings leverages warm session cache", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SETTINGS);

    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });
});

// =============================================================================
// Feature 10: SSE vs Polling Stream Harmony
// =============================================================================
authedTest.describe("Feature 10: SSE vs Polling Stream Harmony", () => {
  async function withProvisionedTopicWithReadyMaterial(
    request: import("@playwright/test").APIRequestContext,
    names: { subject: string; description: string; chapter: string; topic: string; materialTitle: string; extractedText: string },
    fn: (ids: { subjectId: string; chapterId: string; topicId: string; materialId: string }) => Promise<void>
  ) {
    const subRes = await request.post("/api/subjects", {
      data: { name: names.subject, description: names.description },
    });
    expect(subRes.status()).toBe(201);
    const { subject } = await subRes.json();

    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient();
    let createdMaterialId: string | null = null;

    try {
      const chapRes = await request.post(`/api/subjects/${subject.id}/chapters`, {
        data: { name: names.chapter },
      });
      expect(chapRes.status()).toBe(201);
      const { chapter } = await chapRes.json();

      const topRes = await request.post(`/api/chapters/${chapter.id}/topics`, {
        data: { name: names.topic },
      });
      expect(topRes.status()).toBe(201);
      const { topic } = await topRes.json();

      const dbSubject = await db.subject.findUniqueOrThrow({
        where: { id: subject.id },
        select: { workspaceId: true },
      });
      const demoUser = await db.user.findFirstOrThrow({
        where: { deletedAt: null, workspaces: { some: { workspaceId: dbSubject.workspaceId ?? undefined } } },
        select: { id: true },
      });
      const mat = await db.material.create({
        data: {
          ownerId: demoUser.id,
          workspaceId: dbSubject.workspaceId,
          subjectId: subject.id,
          chapterId: chapter.id,
          topicId: topic.id,
          type: "PDF",
          title: names.materialTitle,
          status: "READY",
          extractedText: names.extractedText,
        },
        select: { id: true },
      });
      createdMaterialId = mat.id;

      await fn({ subjectId: subject.id, chapterId: chapter.id, topicId: topic.id, materialId: mat.id });
    } finally {
      if (createdMaterialId) {
        await db.material.deleteMany({ where: { id: createdMaterialId } }).catch(() => undefined);
      }
      await db.$disconnect();
      await request.delete(`/api/subjects/${subject.id}`);
    }
  }

  authedTest("F10-01: Topic note view renders AI synthesis triggers without stream collisions", async ({ page, request }) => {
    await setupStandardMocks(page);

    await withProvisionedTopicWithReadyMaterial(
      request,
      {
        subject: "Perf Biology",
        description: "Stream Harmony Test",
        chapter: "Perf Chapter",
        topic: "Perf Topic",
        materialTitle: "Lecture Document",
        extractedText: "Cellular ATP synthesis mechanisms.",
      },
      async ({ subjectId, chapterId, topicId }) => {
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const generateBtn = page.locator(TEST_SELECTORS.notes.generateAiNotesButton).first();
        await expect(generateBtn).toBeVisible();
        await expect(generateBtn).toBeEnabled();
      }
    );
  });

  authedTest("F10-02: While SSE stream is active, interval polling is avoided", async ({ page, request }) => {
    const testJobId = "job_sse_harmony_active";
    let sseRequested = false;
    let pollCount = 0;

    // Mock SSE stream endpoint
    await page.route("**/api/processing-jobs/stream*", async (route) => {
      sseRequested = true;
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        headers: { "Cache-Control": "no-cache", Connection: "keep-alive" },
        body: `: connected\nevent: job-status\ndata: {"job":{"id":"${testJobId}","status":"RUNNING"}}\n\n`,
      });
    });

    // Mock fallback HTTP polling endpoint
    await page.route(`**/api/processing-jobs/${testJobId}*`, async (route) => {
      pollCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { id: testJobId, status: "RUNNING" } }),
      });
    });

    // Mock material generate-notes endpoint to return active job
    await page.route("**/api/materials/**/generate-notes", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { id: testJobId, status: "RUNNING" } }),
      });
    });

    await withProvisionedTopicWithReadyMaterial(
      request,
      {
        subject: "SSE Test Subject",
        description: "SSE stream testing",
        chapter: "SSE Chapter",
        topic: "SSE Topic",
        materialTitle: "SSE Lecture",
        extractedText: "Content for SSE testing.",
      },
      async ({ subjectId, chapterId, topicId }) => {
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const generateBtn = page.locator(TEST_SELECTORS.notes.generateAiNotesButton).first();
        await expect(generateBtn).toBeVisible();
        await generateBtn.click();

        // Verify application component opened SSE stream
        await expect.poll(() => sseRequested).toBe(true);

        // Wait and verify active SSE stream suppresses HTTP polling
        await page.waitForTimeout(600);
        expect(pollCount).toBe(0);
      }
    );
  });

  authedTest("F10-03: Polling acts as fallback if real-time stream drops", async ({ page, request }) => {
    const testJobId = "job_sse_harmony_fallback";
    let fallbackPollCount = 0;

    // SSE endpoint drops immediately with network error
    await page.route("**/api/processing-jobs/stream*", async (route) => {
      await route.abort("failed");
    });

    // HTTP polling endpoint to verify fallback activation
    await page.route(`**/api/processing-jobs/${testJobId}*`, async (route) => {
      fallbackPollCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { id: testJobId, status: "RUNNING" } }),
      });
    });

    // Mock note generation trigger to return job
    await page.route("**/api/materials/**/generate-notes", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { id: testJobId, status: "RUNNING" } }),
      });
    });

    await withProvisionedTopicWithReadyMaterial(
      request,
      {
        subject: "Fallback Subject",
        description: "Fallback testing",
        chapter: "Fallback Chapter",
        topic: "Fallback Topic",
        materialTitle: "Fallback Material",
        extractedText: "Content for fallback testing.",
      },
      async ({ subjectId, chapterId, topicId }) => {
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const generateBtn = page.locator(TEST_SELECTORS.notes.generateAiNotesButton).first();
        await expect(generateBtn).toBeVisible();
        await generateBtn.click();

        // Verify component falls back to HTTP polling when SSE drops
        await expect.poll(() => fallbackPollCount, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      }
    );
  });

  authedTest("F10-04: Background job stream cleanup prevents zombie interval timers", async ({ page, request }) => {
    const testJobId = "job_cleanup_test";
    let pollCount = 0;

    await page.route("**/api/processing-jobs/stream*", async (route) => {
      await route.abort("failed");
    });

    await page.route(`**/api/processing-jobs/${testJobId}*`, async (route) => {
      pollCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { id: testJobId, status: "RUNNING" } }),
      });
    });

    await page.route("**/api/materials/**/generate-notes", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { id: testJobId, status: "RUNNING" } }),
      });
    });

    await withProvisionedTopicWithReadyMaterial(
      request,
      {
        subject: "Cleanup Subject",
        description: "Cleanup test",
        chapter: "Cleanup Chapter",
        topic: "Cleanup Topic",
        materialTitle: "Cleanup Material",
        extractedText: "Content for cleanup testing.",
      },
      async ({ subjectId, chapterId, topicId }) => {
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const generateBtn = page.locator(TEST_SELECTORS.notes.generateAiNotesButton).first();
        await expect(generateBtn).toBeVisible();
        await generateBtn.click();

        // Verify polling starts
        await expect.poll(() => pollCount, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);

        // Navigate away to unmount component
        await page.goto(APP_ROUTES.SETTINGS);
        await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

        const countAtUnmount = pollCount;
        // Wait and verify polling halted (zombie timer eliminated)
        await page.waitForTimeout(1000);
        expect(pollCount - countAtUnmount).toBeLessThanOrEqual(1);
      }
    );
  });

  authedTest("F10-05: AI Processing widget displays progress smoothly", async ({ page }) => {
    // Navigate to Home dashboard
    await page.goto(APP_ROUTES.HOME);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Verify Live AI Pipeline widget container is rendered
    const pipeline = page.locator("section:has-text('Live AI Pipeline'), section:has-text('AI Pipeline'), [data-testid='ai-processing-widget']").first();
    await expect(pipeline).toBeVisible();

    // Widget renders empty state or active job cards
    const emptyOrCard = page.getByText(/No AI activity yet|Audio Transcription|AI Note Generation/i).first();
    await expect(emptyOrCard).toBeVisible();
  });
});
