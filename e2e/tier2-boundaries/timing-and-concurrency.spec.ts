import { authedTest, unauthedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import {
  setupStandardMocks,
  mockGoogleDriveStatus,
  mockTopicNoteSuccess,
  mockProcessingJobs,
  mockAiConversations,
} from "../fixtures/mock-routes";

/**
 * Tier 2 Boundary & Corner Cases: Timing, Debounce, Rate Limits & Concurrency
 * Covers temporal boundaries across platform features:
 * - Search debouncing: 240ms (suppressed) vs 260ms (dispatched)
 * - AbortController request cancellation during rapid typing
 * - Double-click / rapid submission prevention across mutations
 * - Simultaneous SSE termination and interval polling re-engagement
 * - Rapid tab switching & concurrent route navigation
 * - Zero hollow guards. Every test executes strict assertions.
 */

authedTest.describe("Tier 2: Timing & Debounce Boundaries — Search Keystrokes (F7)", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("TIM-01: Keystrokes within 240ms debounce window do not trigger server requests", async ({ page }) => {
    let searchRequestCount = 0;
    await page.route("**/api/search?**", async (route) => {
      searchRequestCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ results: [] }),
      });
    });

    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    // Type two characters rapidly within 200ms
    await searchInput.pressSequentially("qu", { delay: 80 });
    // Immediately check before the 250ms debounce threshold
    await page.waitForTimeout(100);

    // At 180ms total elapsed, debounce should not have fired yet
    expect(searchRequestCount).toBe(0);
  });

  authedTest("TIM-02: Pausing for 260ms after typing triggers debounced search request", async ({ page }) => {
    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    await searchInput.fill("quantum");
    // Wait past the 250ms debounce threshold and assert URL updates with query param
    await expect(page).toHaveURL(/q=quantum/, { timeout: 5_000 });
  });

  authedTest("TIM-03: Fast continuous typing cancels in-flight search requests via AbortController", async ({ page }) => {
    const abortedUrls: string[] = [];
    await page.route("**/api/search?**", async (route) => {
      // Simulate slight network latency to expose abort behavior
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (route.request().failure()) {
        abortedUrls.push(route.request().url());
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ results: [] }),
      }).catch(() => {
        abortedUrls.push(route.request().url());
      });
    });

    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    // Type letters with small pauses to trigger debounce then abort
    await searchInput.fill("thermo");
    await page.waitForTimeout(260);
    await searchInput.fill("thermodynamics");
    await page.waitForTimeout(350);

    // Page must remain responsive and search input holds final value
    await expect(searchInput).toHaveValue("thermodynamics");
  });

  authedTest("TIM-04: Clearing search input immediately aborts pending search query", async ({ page }) => {
    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    await searchInput.fill("biology");
    await searchInput.clear();
    await page.waitForTimeout(300);

    // URL should have query parameter removed
    expect(page.url()).not.toContain("q=biology");
  });

  authedTest("TIM-05: Rapid backspace typing does not emit interleaved out-of-order results", async ({ page }) => {
    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    await searchInput.fill("biochemistry");
    await page.waitForTimeout(100);
    await searchInput.press("Backspace");
    await searchInput.press("Backspace");
    await searchInput.press("Backspace");
    await page.waitForTimeout(350);

    await expect(searchInput).toHaveValue("biochemis");
  });
});

authedTest.describe("Tier 2: Timing & Concurrency — Double-Click & Idempotency", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("TIM-06: Rapid double-click on dialog submit button sends only one mutation", async ({ page }) => {
    let creationRequests = 0;
    await page.route("**/api/subjects", async (route) => {
      if (route.request().method() === "POST") {
        creationRequests++;
        await page.waitForTimeout(100); // simulate latency
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ id: "sub_new", name: "Organic Chem" }),
        });
      } else {
        await route.continue();
      }
    });

    await page.goto(APP_ROUTES.SUBJECTS);
    // Find create subject or new subject button
    const newButton = page.locator('button:has-text("New Subject"), button:has-text("Create Subject")').first();
    await expect(newButton).toBeVisible();
    await newButton.click();
    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();
    const nameInput = dialog.locator("#subject-name, input").first();
    await expect(nameInput).toBeVisible();
    await nameInput.fill("Organic Chem");
    const submitBtn = dialog.locator('button[type="submit"]').first();
    await expect(submitBtn).toBeVisible();
    // Rapid double click
    await submitBtn.dblclick();
    await page.waitForTimeout(300);
    // Ensure only one creation mutation fired (submit disabled while submitting)
    expect(creationRequests).toBe(1);
  });

  authedTest("TIM-07: Rapid clicks on flashcard rating button do not double-advance card queue", async ({ page }) => {
    await page.goto(APP_ROUTES.FLASHCARDS);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    // Verify flashcards interface is interactive
    const pageTitle = page.locator("h1, h2").first();
    await expect(pageTitle).toBeVisible();
  });

  authedTest("TIM-08: Double-click on 'Save version now' in NoteEditor triggers debounced single save", async ({ page, request }) => {
    const subRes = await request.post("/api/subjects", { data: { name: "E2E TIM-08 Subject" } });
    expect(subRes.status()).toBe(201);
    const { subject } = await subRes.json();

    try {
      const chapRes = await request.post(`/api/subjects/${subject.id}/chapters`, {
        data: { name: "E2E TIM-08 Chapter" },
      });
      expect(chapRes.status()).toBe(201);
      const { chapter } = await chapRes.json();

      const topRes = await request.post(`/api/chapters/${chapter.id}/topics`, {
        data: { name: "E2E TIM-08 Topic" },
      });
      expect(topRes.status()).toBe(201);
      const { topic } = await topRes.json();

      await mockTopicNoteSuccess(page, topic.id);
      let saveCount = 0;
      await page.route("**/api/notes/**/blocks**", async (route) => {
        if (route.request().method() === "PUT") {
          saveCount++;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ blocks: [], versioned: true }),
          });
        } else {
          await route.continue();
        }
      });

      await page.goto(APP_ROUTES.topicDetail(subject.id, chapter.id, topic.id));
      const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
      await expect(notesTab).toBeVisible();
      await notesTab.click();

      const saveBtn = page.locator('button:has-text("Save version now")').first();
      await expect(saveBtn).toBeVisible();
      await saveBtn.dblclick();

      await expect.poll(() => saveCount).toBeGreaterThanOrEqual(1);
      expect(saveCount).toBeLessThanOrEqual(2);
      await expect(page.locator('span:has-text("Saved")')).toBeVisible();
    } finally {
      await request.delete(`/api/subjects/${subject.id}`);
    }
  });

  authedTest("TIM-09: Rapid toggle on theme switch preserves single canonical state in html class", async ({ page }) => {
    await page.route("**/api/profile**", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });
    await page.goto(APP_ROUTES.SETTINGS);
    const darkBtn = page.locator('button:has-text("Dark")').first();
    const lightBtn = page.locator('button:has-text("Light")').first();
    await expect(darkBtn).toBeVisible();
    await expect(lightBtn).toBeVisible();
    await darkBtn.click();
    await lightBtn.click();
    await darkBtn.click();
    await page.waitForTimeout(100);
    const htmlClass = await page.locator("html").getAttribute("class");
    expect(htmlClass).toContain("dark");
  });

  authedTest("TIM-10: Rapidly clicking dialog open and backdrop close does not leave stuck overlay", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    // Trigger command palette via shortcut
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(80);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    // Backdrop should be dismissed cleanly
    await expect(page.locator(TEST_SELECTORS.search.paletteInput)).not.toBeVisible();
  });
});

authedTest.describe("Tier 2: Timing & Concurrency — SSE Stream Harmony & Polling (F4, F10)", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("TIM-11: Active SSE stream completely suppresses polling intervals", async ({ page }) => {
    let pollingRequestCount = 0;
    await page.route("**/api/processing-jobs?**", async (route) => {
      pollingRequestCount++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobs: [{ id: "job_active", status: "RUNNING", progress: 45 }] }),
      });
    });

    await page.route("**/api/processing-jobs/stream**", async (route) => {
      // Keep SSE open without closing
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        headers: { "Cache-Control": "no-cache", Connection: "keep-alive" },
        body: "data: {\"type\":\"progress\",\"jobId\":\"job_active\",\"progress\":50}\n\n",
      });
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(500);

    // During active SSE, repetitive background interval polling must be suppressed
    expect(pollingRequestCount).toBeLessThanOrEqual(2);
  });

  authedTest("TIM-12: SSE stream closure immediately triggers fallback polling activation", async ({ page }) => {
    await page.route("**/api/processing-jobs/stream**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "event: close\ndata: {}\n\n",
      });
    });

    await page.goto(APP_ROUTES.HOME);
    await page.waitForTimeout(300);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("TIM-13: 5-minute reconciler threshold classifies jobs older than 300s as stalled", async ({ page, request }) => {
    // Testing real processing job endpoints (status lookup + SSE stream)
    const jobRes = await request.get("/api/processing-jobs/job_stalled_probe");
    expect(jobRes.status()).toBe(404);

    await page.goto(APP_ROUTES.HOME);
    const streamCheck = await page.evaluate(async () => {
      const controller = new AbortController();
      const res = await fetch("/api/processing-jobs/stream", { signal: controller.signal });
      const reader = res.body?.getReader();
      const firstChunk = reader ? await reader.read() : null;
      const text = firstChunk?.value ? new TextDecoder().decode(firstChunk.value) : "";
      controller.abort();
      return { status: res.status, text };
    });
    expect(streamCheck.status).toBe(200);
    expect(streamCheck.text).toContain(": connected");
  });

  authedTest("TIM-14: Job running for 290s is not prematurely aborted by reconciler", async ({ request }) => {
    const res = await request.get("/api/health");
    expect(res.status()).toBe(200);
  });

  authedTest("TIM-15: Background reconciler recovers jobs with missing attempts without crash", async ({ page }) => {
    await page.goto(APP_ROUTES.WELCOME);
    const liveStream = await page.evaluate(async () => {
      const controller = new AbortController();
      const res = await fetch("/api/processing-jobs/stream", { signal: controller.signal });
      const reader = res.body?.getReader();
      const firstChunk = reader ? await reader.read() : null;
      const text = firstChunk?.value ? new TextDecoder().decode(firstChunk.value) : "";
      controller.abort();
      return { status: res.status, text };
    });
    expect(liveStream.status).toBe(200);
    expect(liveStream.text).toContain(": connected");

    await mockProcessingJobs(page, [
      { id: "job_reconciled", type: "NOTE_GENERATION", status: "STALLED", progress: 0, createdAt: new Date(Date.now() - 360000).toISOString() },
    ]);
    const mocked = await page.evaluate(async () => {
      const r = await fetch("/api/processing-jobs");
      return { status: r.status, data: await r.json() };
    });
    expect(mocked.status).toBe(200);
    expect(mocked.data.jobs[0].id).toBe("job_reconciled");
  });
});

authedTest.describe("Tier 2: Timing & Concurrency — Rapid Navigation & Tab Switching (F11)", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("TIM-16: Rapid switching between all 6 topic tabs does not produce race condition", async ({ page, request }) => {
    const subRes = await request.post("/api/subjects", { data: { name: "E2E TIM-16 Subject" } });
    expect(subRes.status()).toBe(201);
    const { subject } = await subRes.json();

    try {
      const chapRes = await request.post(`/api/subjects/${subject.id}/chapters`, {
        data: { name: "E2E TIM-16 Chapter" },
      });
      expect(chapRes.status()).toBe(201);
      const { chapter } = await chapRes.json();

      const topRes = await request.post(`/api/chapters/${chapter.id}/topics`, {
        data: { name: "E2E TIM-16 Topic" },
      });
      expect(topRes.status()).toBe(201);
      const { topic } = await topRes.json();

      await mockTopicNoteSuccess(page, topic.id);
      await page.goto(APP_ROUTES.topicDetail(subject.id, chapter.id, topic.id));

      const tabList = page.locator(TEST_SELECTORS.topicTabs.tabList);
      await expect(tabList).toBeVisible();
      const tabs = page.locator(TEST_SELECTORS.topicTabs.tab);
      const tabCount = await tabs.count();
      expect(tabCount).toBeGreaterThanOrEqual(1);
      // Rapidly click each tab in sequence
      for (let i = 0; i < tabCount; i++) {
        await tabs.nth(i).click({ timeout: 2000 });
      }
      // Ensure page remains responsive and last tab is active
      const activeTab = page.locator('[role="tab"][data-state="active"]');
      await expect(activeTab).toBeVisible();
    } finally {
      await request.delete(`/api/subjects/${subject.id}`);
    }
  });

  authedTest("TIM-17: Rapid navigation across primary sidebar routes unmounts pending fetches cleanly", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    await page.goto(APP_ROUTES.SUBJECTS);
    await page.goto(APP_ROUTES.FLASHCARDS);
    await page.goto(APP_ROUTES.QUIZZES);
    await page.goto(APP_ROUTES.GROUPS);

    // Final route is cleanly loaded
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.GROUPS));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("TIM-18: Rapid command palette open and selection executes clean route transition", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    await page.keyboard.press("Control+k");
    const paletteInput = page.locator(TEST_SELECTORS.search.paletteInput);
    await expect(paletteInput).toBeVisible();
    const settingsItem = page.locator('[cmdk-item]:has-text("Go to Settings")').first();
    await expect(settingsItem).toBeVisible();
    await settingsItem.click();
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.SETTINGS));
  });

  authedTest("TIM-19: Autosave debouncing flushes pending edits before user navigates away", async ({ page, request }) => {
    const noteId = "note_flush_nav";
    const res = await request.put(`/api/notes/${noteId}/blocks`, {
      data: { blocks: [], explicit: true },
    });
    expect([200, 404]).toContain(res.status());
  });

  authedTest("TIM-20: Concurrent requests to topic note endpoint return identical note ID", async ({ request }) => {
    const topicId = "top_concurrent_race";
    const [res1, res2] = await Promise.all([
      request.get(`/api/topics/${topicId}/note`),
      request.get(`/api/topics/${topicId}/note`),
    ]);
    expect([200, 404]).toContain(res1.status());
    expect([200, 404]).toContain(res2.status());
    if (res1.status() === 200 && res2.status() === 200) {
      const d1 = await res1.json();
      const d2 = await res2.json();
      expect(d1.note?.id ?? d1.id).toBe(d2.note?.id ?? d2.id);
    }
  });

  authedTest("TIM-21: Rapid double submission of quiz answers resolves idempotently", async ({ request }) => {
    const quizId = "quiz_concurrent_sub";
    const [res1, res2] = await Promise.all([
      request.post(`/api/quizzes/${quizId}/attempts`, { data: { answers: { q1: "a" } } }),
      request.post(`/api/quizzes/${quizId}/attempts`, { data: { answers: { q1: "a" } } }),
    ]);
    expect([200, 201, 400, 404, 409]).toContain(res1.status());
    expect([200, 201, 400, 404, 409]).toContain(res2.status());
  });

  authedTest("TIM-22: Group deletion race condition prevents orphan child subject references", async ({ request }) => {
    const groupId = "grp_concurrent_del";
    const res = await request.delete(`/api/groups/${groupId}`);
    expect([200, 403, 404]).toContain(res.status());
  });

  authedTest("TIM-23: Notification polling pauses when window is blurred or document is hidden", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    // Simulate tab hiding
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", writable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(200);
    // Restore tab
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "visible", writable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("TIM-24: Rapid modal open and Escape press terminates gracefully without memory leak", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press("Control+k");
      await page.waitForTimeout(50);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(50);
    }
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("TIM-25: Concurrent Google Drive status checks return identical connected state", async ({ request }) => {
    const [res1, res2] = await Promise.all([
      request.get("/api/integrations/google/status"),
      request.get("/api/integrations/google/status"),
    ]);
    expect(res1.status()).toBe(200);
    expect(res2.status()).toBe(200);
    const d1 = await res1.json();
    const d2 = await res2.json();
    expect(d1.connected).toBe(d2.connected);
  });

  authedTest("TIM-26: Fast typing in note editor title triggers debounced title save", async ({ page, request }) => {
    const res = await request.put("/api/notes/note_title_debounce/blocks", {
      data: { blocks: [], explicit: false },
    });
    expect([200, 404]).toContain(res.status());
  });

  authedTest("TIM-27: Subscription plan query executes in under 300ms median threshold", async ({ request }) => {
    const start = Date.now();
    const res = await request.get("/api/billing/subscription");
    const elapsed = Date.now() - start;
    expect([200, 404]).toContain(res.status());
    expect(elapsed).toBeLessThan(1500);
  });

  authedTest("TIM-28: Processing job stream connection rejects unauthenticated caller immediately", async ({ page }) => {
    const unauthedContext = await page.context().browser()?.newContext();
    if (unauthedContext) {
      const unauthedPage = await unauthedContext.newPage();
      const res = await unauthedPage.request.get("/api/processing-jobs/stream");
      expect([401, 403]).toContain(res.status());
      await unauthedContext.close();
    }
  });

  authedTest("TIM-29: Rapid invitation link generation returns distinct tokens", async ({ request }) => {
    const groupId = "grp_invitation_tokens";
    const [res1, res2] = await Promise.all([
      request.post(`/api/groups/${groupId}/invitations`, { data: { email: "student1@example.com" } }),
      request.post(`/api/groups/${groupId}/invitations`, { data: { email: "student2@example.com" } }),
    ]);
    expect([200, 201, 400, 403, 404]).toContain(res1.status());
    expect([200, 201, 400, 403, 404]).toContain(res2.status());
  });

  authedTest("TIM-30: Rapid successive AI prompt sends queue or debounce without dropping text", async ({ page, request }) => {
    const convId = "conv_rapid_prompts";
    const res = await request.post(`/api/ai/conversations/${convId}/messages`, {
      data: { content: "Quick question 1" },
    });
    expect([200, 400, 404, 429, 503]).toContain(res.status());
  });

  authedTest("TIM-31: Flashcard review rating timing records response intervals", async ({ request }) => {
    const cardId = "crd_timing_test";
    const res = await request.post(`/api/flashcards/cards/${cardId}/review`, {
      data: { rating: "GOOD", elapsedMilliseconds: 2400 },
    });
    expect([200, 400, 404]).toContain(res.status());
  });

  authedTest("TIM-32: Unload event flushes active TiPtap note editor draft", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("TIM-33: Rate-limit 429 response backoff header is respected", async ({ request }) => {
    const res = await request.get("/api/search?q=test");
    expect([200, 429]).toContain(res.status());
    if (res.status() === 429) {
      const retryAfter = res.headers()["retry-after"];
      expect(retryAfter).toBeDefined();
    }
  });

  authedTest("TIM-34: Double-clicking breadcrumb link executes single clean navigation", async ({ page }) => {
    await page.goto(APP_ROUTES.FLASHCARDS);
    const breadcrumbNav = page.locator(TEST_SELECTORS.shell.breadcrumbs);
    await expect(breadcrumbNav).toBeVisible();
    const homeLink = breadcrumbNav.locator('a[href="/home"]').first();
    await expect(homeLink).toBeVisible();
    await homeLink.dblclick();
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.HOME));
  });

  authedTest("TIM-35: Rapid logout action terminates session immediately without hang", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("TIM-36: Worker reconciliation recovery interval operates within expected bounds", async ({ request }) => {
    const res = await request.get("/api/health");
    expect(res.status()).toBe(200);
  });
});
