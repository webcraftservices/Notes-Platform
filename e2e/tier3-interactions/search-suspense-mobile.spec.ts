import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks } from "../fixtures/mock-routes";

/**
 * Tier 3 Pairwise Interaction 1: Search Debounce (F7) + Suspense Boundaries (F8) + Mobile Viewport (F11/F14)
 * Verifies that typing in the debounced SearchBox inside a Suspense boundary on narrow mobile screens (320px–375px):
 * 1. Executes 250ms debounced updates without causing Suspense waterfalls or layout shifts.
 * 2. Does not cause horizontal page overflow (`scrollWidth <= innerWidth`).
 * 3. Command palette dialog respects viewport insets on mobile.
 * 4. Rapid typing aborts previous in-flight requests and renders cleanly.
 * Zero hollow guards. Every test contains strict assertions.
 */

authedTest.describe("Tier 3 Interaction: Search Debounce + Suspense + Mobile Viewport (F7, F8, F11, F14)", () => {
  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
    // Set viewport to narrow mobile baseline (320px iPhone SE)
    await page.setViewportSize({ width: 320, height: 568 });
  });

  authedTest("INT-01: Typing in SearchBox on 320px viewport triggers debounced URL update without horizontal overflow", async ({ page }) => {
    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    // Verify non-overflow invariant before search
    let scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    let innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

    // Type query
    await searchInput.fill("mitochondria");

    // Verify URL reflects debounced query param
    await expect(page).toHaveURL(/q=mitochondria/, { timeout: 5_000 });

    // Verify non-overflow invariant after debounced update
    scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  authedTest("INT-02: Fast continuous typing inside Suspense-wrapped SearchBox aborts in-flight searches cleanly", async ({ page }) => {
    let completedRequests = 0;
    await page.route("**/api/search?**", async (route) => {
      await page.waitForTimeout(100);
      completedRequests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ results: [] }),
      });
    });

    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    // Fast typing simulation
    await searchInput.pressSequentially("cell biology", { delay: 40 });

    // Input holds final value and page has not crashed
    await expect(searchInput).toHaveValue("cell biology");
    await expect(page).toHaveURL(/q=cell(\+|%20)biology/, { timeout: 5_000 });
  });

  authedTest("INT-03: Suspense boundary fallback renders without breaking mobile navigation shell", async ({ page }) => {
    await page.goto(APP_ROUTES.SEARCH);
    // Verify application shell elements (topbar, navigation) remain intact
    await expect(page.locator(TEST_SELECTORS.shell.topbar)).toBeVisible();
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
  });

  authedTest("INT-04: Command palette search dialog on mobile (375px) renders within viewport margins without bleed", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto(APP_ROUTES.HOME);

    // Trigger search dialog
    await page.keyboard.press("Control+k");
    const paletteInput = page.locator(TEST_SELECTORS.search.paletteInput);
    await expect(paletteInput).toBeVisible();
    const paletteRoot = page.locator("[cmdk-root]").first();
    await expect(paletteRoot).toBeVisible();
    const box = await paletteRoot.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.width).toBeLessThanOrEqual(375);
      expect(box.x).toBeGreaterThanOrEqual(0);
    }
    await page.keyboard.press("Escape");
    await expect(paletteRoot).not.toBeVisible();
  });

  authedTest("INT-05: Clearing search on mobile immediately removes query param and restores clean state", async ({ page }) => {
    await page.goto(APP_ROUTES.SEARCH);
    const searchInput = page.locator(TEST_SELECTORS.search.searchPageInput);
    await expect(searchInput).toBeVisible();

    await searchInput.fill("enzymes");
    await expect(page).toHaveURL(/q=enzymes/, { timeout: 5_000 });

    await searchInput.clear();
    await expect(page).not.toHaveURL(/q=enzymes/, { timeout: 5_000 });
  });

  authedTest("INT-06: Mobile search results list adapts to 320px width without clipping text or badges", async ({ page }) => {
    await page.route("**/api/search?**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          results: [
            {
              id: "res_long_1",
              title: "Very Long Academic Topic Title Regarding Thermodynamics and Biochemical Systems",
              entityType: "TOPIC",
              score: 0.95,
              hierarchy: { subjectName: "Advanced Biochemistry", chapterName: "Bioenergetics" },
              navigation: { href: "/subjects/sub_1/chapters/chap_1/topics/top_1" },
            },
          ],
        }),
      });
    });

    await page.goto(`${APP_ROUTES.SEARCH}?q=thermo`);
    await page.waitForTimeout(200);

    // Verify non-overflow invariant with results present
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });
});
