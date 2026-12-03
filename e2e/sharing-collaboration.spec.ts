import { authedTest, unauthedTest, expect } from "./fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "./fixtures/test-selectors";
import { setupStandardMocks } from "./fixtures/mock-routes";

unauthedTest.describe("Legacy Cleanup: Groups & Invitation Route Guards", () => {
  unauthedTest("1. Unauthenticated access to /groups redirects to /sign-in", async ({ page }) => {
    await page.goto(APP_ROUTES.GROUPS);
    await expect(page).toHaveURL(/\/sign-in.*callbackUrl=%2Fgroups/);
  });

  unauthedTest("2. Invalid group invitation token redirects to /sign-in or shows invalid status", async ({ page }) => {
    await page.goto(APP_ROUTES.groupInvitation("invalid-test-token-12345"));
    // Invitations require sign-in first or display invalid invitation state
    await expect(page.locator("h1, h2, [role='alert'], input#email").first()).toBeVisible();
  });
});

authedTest.describe("Legacy Cleanup: Authenticated Study Groups Collaboration", () => {
  authedTest("3. Authenticated user accesses /groups collaboration dashboard", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.GROUPS);

    // Verify main content container and group heading
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    await expect(page.locator("h1:has-text('Group'), h2:has-text('Group')").first()).toBeVisible();
  });

  authedTest("4. Group list provides accessible 'New Group' creation action", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.GROUPS);

    const newGroupBtn = page.locator(TEST_SELECTORS.groups.newGroupButton).first();
    await expect(newGroupBtn).toBeVisible();
  });
});
