import { authedTest, unauthedTest, expect } from "./fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "./fixtures/test-selectors";
import { setupStandardMocks } from "./fixtures/mock-routes";

unauthedTest.describe("Legacy Cleanup: Public Marketing & Sign-In Verification", () => {
  unauthedTest("1. Welcome portal renders public marketing headline and intro CTA", async ({ page }) => {
    await page.goto(APP_ROUTES.WELCOME);
    await expect(page).toHaveTitle(/Zenote/i);

    // Verify critical public marketing elements
    await expect(page.locator("h1")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('a[href="/welcome/intro"]').first()).toBeVisible({ timeout: 10_000 });
  });

  unauthedTest("2. Sign-in page rendering and form validation on empty submission", async ({ page }) => {
    await page.goto(APP_ROUTES.SIGN_IN);

    const emailInput = page.locator(TEST_SELECTORS.auth.emailInput).first();
    const passwordInput = page.locator(TEST_SELECTORS.auth.passwordInput).first();
    const submitBtn = page.locator(TEST_SELECTORS.auth.submitButton).first();

    await expect(emailInput).toBeVisible();
    await expect(passwordInput).toBeVisible();
    await expect(submitBtn).toBeVisible();

    // Submit empty form and verify client-side validation
    await submitBtn.click();
    await expect(emailInput).toBeFocused();
  });

  unauthedTest("3. Unauthenticated access to /home redirects to /sign-in", async ({ page }) => {
    await page.goto(APP_ROUTES.HOME);
    await expect(page).toHaveURL(/\/sign-in.*callbackUrl/);
  });
});

authedTest.describe("Legacy Cleanup: Authenticated Shell & Command Palette", () => {
  authedTest("4. Authenticated user accesses Command Palette via shortcut on /home", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    // Verify authenticated home shell loaded
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Trigger Command Palette via keyboard shortcut
    const isMac = process.platform === "darwin";
    const modifier = isMac ? "Meta" : "Control";
    await page.keyboard.press(`${modifier}+k`);

    // Verify palette input appears and is focused
    const paletteInput = page.locator(TEST_SELECTORS.search.paletteInput).first();
    await expect(paletteInput).toBeVisible();
    await expect(paletteInput).toBeFocused();

    // Dismiss with Escape
    await page.keyboard.press("Escape");
    await expect(paletteInput).not.toBeVisible();
  });
});
