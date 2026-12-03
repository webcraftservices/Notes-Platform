import { authedTest, unauthedTest, expect } from "./fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "./fixtures/test-selectors";
import { setupStandardMocks } from "./fixtures/mock-routes";

unauthedTest.describe("Legacy Cleanup: Flashcards & Quizzes Route Guards", () => {
  unauthedTest("1. Unauthenticated access to /flashcards redirects to /sign-in", async ({ page }) => {
    await page.goto(APP_ROUTES.FLASHCARDS);
    await expect(page).toHaveURL(/\/sign-in.*callbackUrl=%2Fflashcards/);
  });

  unauthedTest("2. Unauthenticated access to /quizzes redirects to /sign-in (replaces /quiz)", async ({ page }) => {
    await page.goto(APP_ROUTES.QUIZZES);
    await expect(page).toHaveURL(/\/sign-in.*callbackUrl=%2Fquizzes/);
  });
});

authedTest.describe("Legacy Cleanup: Authenticated Study Tools Views", () => {
  authedTest("3. Authenticated user accesses /flashcards library view", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.FLASHCARDS);

    // Verify page shell and heading
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    await expect(page.locator("h1:has-text('Flashcard'), h2:has-text('Flashcard')").first()).toBeVisible();
  });

  authedTest("4. Authenticated user accesses /quizzes assessment view", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.QUIZZES);

    // Verify page shell and heading
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    await expect(page.locator("h1:has-text('Quiz'), h2:has-text('Quiz')").first()).toBeVisible();
  });
});
