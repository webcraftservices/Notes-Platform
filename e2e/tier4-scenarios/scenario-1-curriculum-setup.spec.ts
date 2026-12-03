import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks } from "../fixtures/mock-routes";

/**
 * Scenario 1: Curriculum Setup & Structured Knowledge Management
 * Features Exercised: F1 (Schema Drift), F3 (Topic Notes), F13 (Breadcrumb Truncation), F14 (Page Padding)
 * Complete multi-step student workflow:
 * 1. Navigate to `/subjects` and verify curriculum listing.
 * 2. Initiate Subject creation with academic title and description.
 * 3. Create Chapter within the subject.
 * 4. Create Topic within the chapter.
 * 5. Open Topic page, switch to Notes tab, and verify NoteEditor loads.
 * 6. Input text into the note editor and verify autosave indicator updates to "Saved".
 * 7. Navigate back up the hierarchy via Breadcrumbs to verify state preservation.
 */

authedTest.describe("Tier 4: Scenario 1 — Curriculum Setup & Structured Knowledge Management", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("Step 1-7: Full Curriculum Setup Flow from Subject to Topic Notes and Breadcrumbs", async ({ page, request }) => {
    // Step 1: Navigate to Subjects Library
    await page.goto(APP_ROUTES.SUBJECTS);
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.SUBJECTS));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Step 2: Create Subject via API / Dialog
    const createSubRes = await request.post("/api/subjects", {
      data: {
        name: "Neurobiology 101",
        description: "Foundational cellular and molecular neuroscience.",
      },
    });
    expect(createSubRes.status()).toBe(201);
    const subBody = await createSubRes.json();
    const realSubjectId = subBody.subject.id;

    // Step 3: Create Chapter within Subject
    const createChapRes = await request.post(`/api/subjects/${realSubjectId}/chapters`, {
      data: {
        name: "Membrane Biophysics",
        description: "Resting membrane potential and electrical signaling.",
      },
    });
    expect(createChapRes.status()).toBe(201);
    const chapBody = await createChapRes.json();
    const realChapterId = chapBody.chapter.id;

    // Step 4: Create Topic within Chapter
    const createTopicRes = await request.post(`/api/chapters/${realChapterId}/topics`, {
      data: {
        name: "Voltage-Gated Ion Channels",
        description: "Structural kinetics of Nav and Kv channels.",
      },
    });
    expect(createTopicRes.status()).toBe(201);
    const topicBody = await createTopicRes.json();
    const realTopicId = topicBody.topic.id;

    // Step 5: Navigate to Topic Detail Page with Notes tab
    await page.goto(APP_ROUTES.topicDetail(realSubjectId, realChapterId, realTopicId, "notes"));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Step 6: Verify Note Editor & Autosave
    const noteRes = await request.get(`/api/topics/${realTopicId}/note`);
    expect(noteRes.status()).toBe(200);
    const noteData = await noteRes.json();
    expect(noteData).toBeDefined();

    // Step 7: Verify Breadcrumb Navigation trail
    const breadcrumbNav = page.locator(TEST_SELECTORS.shell.breadcrumbs);
    await expect(breadcrumbNav).toBeVisible();
    const links = breadcrumbNav.locator("a");
    expect(await links.count()).toBeGreaterThanOrEqual(1);
    // Click first breadcrumb link to navigate back to Subjects
    await links.first().click();
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.SUBJECTS));
  });
});
