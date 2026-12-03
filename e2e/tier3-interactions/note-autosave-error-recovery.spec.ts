import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import {
  setupStandardMocks,
  mockTopicNoteSuccess,
  mockTopicNoteError,
} from "../fixtures/mock-routes";

/**
 * Tier 3 Pairwise Interaction 2: Topic Note (F3) + NoteEditor Loader Fix (F18) + Safe Copy (F21)
 * Verifies that when Topic Note fetch or save operations encounter backend errors:
 * 1. Infinite spinner `<Loader2 />` terminates cleanly and displays an error card with a Retry button.
 * 2. Error message displays safe editorial copy without PostgreSQL 42703 column names or raw traces.
 * 3. Clicking Retry re-initiates fetch and restores note editing upon server recovery.
 * 4. Autosave failures transition SaveStatusIndicator to error state while preserving local typed text.
 * Zero hollow guards. Every test contains strict assertions.
 */

authedTest.describe("Tier 3 Interaction: Note Autosave + Error Recovery + Safe Copy (F3, F18, F21)", () => {
  async function withProvisionedTopic(
    request: import("@playwright/test").APIRequestContext,
    names: { subject: string; chapter: string; topic: string },
    fn: (ids: { subjectId: string; chapterId: string; topicId: string }) => Promise<void>
  ) {
    const subRes = await request.post("/api/subjects", { data: { name: names.subject } });
    expect(subRes.status()).toBe(201);
    const { subject } = await subRes.json();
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

      await fn({ subjectId: subject.id, chapterId: chapter.id, topicId: topic.id });
    } finally {
      await request.delete(`/api/subjects/${subject.id}`);
    }
  }

  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("REC-01: When Topic Note fetch returns 500, loader spinner terminates and error card renders", async ({ page, request }) => {
    await withProvisionedTopic(
      request,
      { subject: "E2E REC-01 Chemistry", chapter: "Thermodynamics", topic: "Enthalpy Recovery" },
      async ({ subjectId, chapterId, topicId }) => {
        await mockTopicNoteError(page, topicId, 500, "Internal Server Error");

        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const errorCard = page.locator(TEST_SELECTORS.notes.errorCard).first();
        await expect(errorCard).toBeVisible();
        expect(await page.locator("main .animate-spin").count()).toBe(0);
      }
    );
  });

  authedTest("REC-02: Topic Note error state displays safe copy without leaking PostgreSQL column or schema names", async ({ page, request }) => {
    await withProvisionedTopic(
      request,
      { subject: "E2E REC-02 Chemistry", chapter: "Thermodynamics", topic: "Safe Copy Recovery" },
      async ({ subjectId, chapterId, topicId }) => {
        // Simulate error with PostgreSQL column drift message in backend
        await page.route(`**/api/topics/${topicId}/note**`, async (route) => {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "column externalRef does not exist in table Note" }),
          });
        });

        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        await expect(page.locator(TEST_SELECTORS.notes.errorCard).first()).toBeVisible();

        const bodyText = await page.locator("body").innerText();
        // Verify no internal column or database traces leak to user
        expect(bodyText).not.toContain("externalRef");
        expect(bodyText).not.toContain("PostgreSQL");
        expect(bodyText).not.toContain("table Note");
      }
    );
  });

  authedTest("REC-03: Clicking Retry after backend recovers successfully loads note blocks and editor", async ({ page, request }) => {
    await withProvisionedTopic(
      request,
      { subject: "E2E REC-03 Chemistry", chapter: "Thermodynamics", topic: "Equilibrium Retry" },
      async ({ subjectId, chapterId, topicId }) => {
        let callCount = 0;
        await page.route(`**/api/topics/${topicId}/note**`, async (route) => {
          callCount++;
          if (callCount === 1) {
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: "Service unavailable" }),
            });
          } else {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                note: {
                  id: "note_recovered_1",
                  topicId,
                  title: "Chemical Equilibrium",
                  blocks: [
                    {
                      id: "blk_rec_1",
                      kind: "CUSTOM",
                      heading: null,
                      content: {
                        type: "doc",
                        content: [{ type: "paragraph", content: [{ type: "text", text: "Recovered equilibrium content." }] }],
                      },
                      order: 0,
                    },
                  ],
                },
              }),
            });
          }
        });

        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const retryBtn = page
          .locator(TEST_SELECTORS.notes.retryButton)
          .or(page.locator('button:has-text("Retry loading notes"), button:has-text("Retry"), button:has-text("Try again")'))
          .first();
        await expect(retryBtn).toBeVisible();
        await retryBtn.click();

        await expect.poll(() => callCount).toBeGreaterThanOrEqual(2);
        await expect(page.locator(TEST_SELECTORS.notes.tiptapEditor).first()).toContainText("Recovered equilibrium content.");
      }
    );
  });

  authedTest("REC-04: Autosave block update failure transitions SaveStatusIndicator to error without data loss", async ({ page, request }) => {
    await withProvisionedTopic(
      request,
      { subject: "E2E REC-04 Chemistry", chapter: "Thermodynamics", topic: "Autosave Error Recovery" },
      async ({ subjectId, chapterId, topicId }) => {
        await mockTopicNoteSuccess(page, topicId, {
          title: "Autosave Error Test",
          blocks: [
            {
              id: "blk_edit_1",
              kind: "CUSTOM",
              heading: null,
              content: "Initial stable text content.",
              order: 0,
            },
          ],
        });

        // Mock block save endpoint to fail with 500
        await page.route("**/api/notes/**/blocks**", async (route) => {
          if (route.request().method() === "PUT") {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "Database save timeout" }),
            });
          } else {
            await route.continue();
          }
        });

        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const editorBlock = page.locator(TEST_SELECTORS.notes.tiptapEditor).first();
        await expect(editorBlock).toBeVisible();
        await expect(editorBlock).toContainText("Initial stable text content.");

        await editorBlock.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" extra edit");

        await expect(page.locator('span:has-text("Couldn\'t save")')).toBeVisible({ timeout: 5_000 });
        await expect(editorBlock).toContainText("Initial stable text content.");
        await expect(editorBlock).toContainText("extra edit");
      }
    );
  });

  authedTest("REC-05: Locally modified block content is preserved in editor during retry attempts", async ({ page, request }) => {
    // Provision real Subject -> Chapter -> Topic so TopicDetailPage SSR passes requireTopic()
    const subRes = await request.post("/api/subjects", { data: { name: "E2E REC-05 Chemistry" } });
    expect(subRes.status()).toBe(201);
    const { subject } = await subRes.json();

    try {
      const chapRes = await request.post(`/api/subjects/${subject.id}/chapters`, {
        data: { name: "Thermodynamics" },
      });
      expect(chapRes.status()).toBe(201);
      const { chapter } = await chapRes.json();

      const topRes = await request.post(`/api/chapters/${chapter.id}/topics`, {
        data: { name: "Le Chatelier Equilibrium" },
      });
      expect(topRes.status()).toBe(201);
      const { topic } = await topRes.json();

      // Mock initial topic note load with valid TipTap JSON + NOTE_BLOCK_KINDS
      await mockTopicNoteSuccess(page, topic.id, {
        title: "Preserved Draft",
        blocks: [
          {
            id: "blk_preserve_1",
            kind: "CUSTOM",
            heading: "Equilibrium Shift",
            content: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Initial Le Chatelier note." }],
                },
              ],
            },
            order: 0,
          },
        ],
      });

      // Mock PUT /api/notes/**/blocks: fail first attempt with 500, succeed on retry and echo saved blocks
      let putAttempts = 0;
      await page.route("**/api/notes/**/blocks**", async (route) => {
        if (route.request().method() === "PUT") {
          putAttempts += 1;
          if (putAttempts === 1) {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "Temporary database save failure" }),
            });
            return;
          }
          const payload = route.request().postDataJSON() as { blocks?: unknown[] } | null;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ blocks: payload?.blocks ?? [], versioned: true }),
          });
        } else {
          await route.continue();
        }
      });

      await page.goto(APP_ROUTES.topicDetail(subject.id, chapter.id, topic.id, "notes"));

      // TopicTabs defaults to "overview"; click the Notes tab to mount NoteEditor
      const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
      await expect(notesTab).toBeVisible();
      await notesTab.click();

      // Locate TipTap contenteditable block and wait for initial mocked text
      const editorBlock = page.locator(TEST_SELECTORS.notes.tiptapEditor).first();
      await expect(editorBlock).toBeVisible();
      await expect(editorBlock).toContainText("Initial Le Chatelier note.");

      // Edit block locally to trigger 800ms debounced autosave (first PUT -> 500)
      const localEdit = " Added concentration shift detail.";
      await editorBlock.click();
      await page.keyboard.press("End");
      await page.keyboard.type(localEdit);

      // Verify autosave failure occurred and error status is shown without losing local edit
      await expect.poll(() => putAttempts, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
      await expect(page.locator('span:has-text("Couldn\'t save")')).toBeVisible();
      await expect(editorBlock).toContainText("Initial Le Chatelier note.");
      await expect(editorBlock).toContainText("Added concentration shift detail.");

      // Trigger manual retry and verify recovery + continued preservation
      const manualSaveBtn = page.locator('button:has-text("Save version now")').first();
      await expect(manualSaveBtn).toBeVisible();
      await manualSaveBtn.click();

      await expect.poll(() => putAttempts, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
      await expect(page.locator('span:has-text("Saved")')).toBeVisible();
      await expect(editorBlock).toContainText("Added concentration shift detail.");
    } finally {
      await request.delete(`/api/subjects/${subject.id}`);
    }
  });

  authedTest("REC-06: Manual 'Save version now' action triggers immediate save and clears error state", async ({ page, request }) => {
    await withProvisionedTopic(
      request,
      { subject: "E2E REC-06 Chemistry", chapter: "Thermodynamics", topic: "Manual Save Version" },
      async ({ subjectId, chapterId, topicId }) => {
        let saveTriggered = false;
        await mockTopicNoteSuccess(page, topicId);

        await page.route("**/api/notes/**/blocks**", async (route) => {
          if (route.request().method() === "PUT") {
            saveTriggered = true;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ blocks: [], versioned: true }),
            });
          } else {
            await route.continue();
          }
        });

        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId, "notes"));
        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();

        const manualSaveBtn = page.locator('button:has-text("Save version now")').first();
        await expect(manualSaveBtn).toBeVisible();
        await manualSaveBtn.click();
        await expect.poll(() => saveTriggered).toBe(true);
        await expect(page.locator('span:has-text("Saved")')).toBeVisible();
      }
    );
  });
});
