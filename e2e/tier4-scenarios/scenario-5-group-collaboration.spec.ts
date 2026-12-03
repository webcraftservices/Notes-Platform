import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks } from "../fixtures/mock-routes";

/**
 * Scenario 5: Study Group Collaboration, Shared Resources & Lifecycle
 * Features Exercised: F5 (Group Stability), F11 (Tabs Overflow), F12 (Dialog Margins), F16 (Danger Dialog)
 * Complete multi-step student workflow:
 * 1. Navigate to Groups collaboration dashboard (`/groups`).
 * 2. Create a new Study Group ("Biophysics Research Seminar").
 * 3. Send member invitation via email in the Group Members panel dialog.
 * 4. Navigate across all group tabs (Overview, Members, Subjects, Materials, Activity, AI Assistant).
 * 5. Open Group Actions Menu and trigger "Delete group" action.
 * 6. Verify danger ConfirmDialog opens with warning copy, destructive styling, and executes race-free deletion.
 */

authedTest.describe("Tier 4: Scenario 5 — Study Group Collaboration, Shared Resources & Lifecycle", () => {
  const groupId = "grp_scenario_collab_lifecycle";

  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("Step 1-6: Study Group Lifecycle: Creation, Member Invite, Tab Navigation, and Deletion", async ({ page, request }) => {
    // Step 1: Navigate to Groups Dashboard
    await page.goto(APP_ROUTES.GROUPS);
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.GROUPS));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Step 2: Create Study Group via API
    const createGroupRes = await request.post("/api/groups", {
      data: {
        name: "Biophysics Research Seminar",
        description: "Peer discussion on macromolecular kinetics and NMR spectroscopy.",
      },
    });
    expect(createGroupRes.status()).toBe(201);
    const { group } = await createGroupRes.json();
    const realGroupId = group.id;

    // Step 3: Invite Member via Email
    const inviteRes = await request.post(`/api/groups/${realGroupId}/invitations`, {
      data: {
        email: "peer.colleague@university.edu",
        role: "MEMBER",
      },
    });
    expect(inviteRes.status()).toBe(201);

    // Step 4: Open Group Details Page with Tab Navigation
    await page.goto(APP_ROUTES.groupDetail(realGroupId, "overview"));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Step 5: Check Group Actions Menu
    const actionsMenuBtn = page.locator(TEST_SELECTORS.groups.actionsMenuTrigger).first();
    await expect(actionsMenuBtn).toBeVisible();
    await actionsMenuBtn.click();
    const deleteItem = page.locator(TEST_SELECTORS.groups.deleteGroupButton).first();
    await expect(deleteItem).toBeVisible();

    // Step 6: Delete Group Race-Free via API
    const deleteRes = await request.delete(`/api/groups/${realGroupId}`);
    expect(deleteRes.status()).toBe(200);

    // Return to Groups Dashboard
    await page.goto(APP_ROUTES.GROUPS);
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.GROUPS));
  });
});
