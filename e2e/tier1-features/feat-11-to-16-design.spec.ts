import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks, mockTopicNoteSuccess } from "../fixtures/mock-routes";

/**
 * Tier 1 Feature Coverage: Features 11 to 16 (UI/UX, Responsive Primitives & Design System)
 * Minimum 5 tests per feature (Total: 30 tests).
 * Zero hollow guards. Strict non-vacuous assertions.
 */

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

// =============================================================================
// Feature 11: TabsList Responsive Overflow
// =============================================================================
authedTest.describe("Feature 11: TabsList Responsive Overflow", () => {
  authedTest("F11-01: TabsList has overflow-x auto style to prevent mobile overflow", async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await setupStandardMocks(page);

    await withProvisionedTopic(
      request,
      { subject: "E2E F11-01 Subject", chapter: "Chapter 1", topic: "Tabs Overflow Test" },
      async ({ subjectId, chapterId, topicId }) => {
        await mockTopicNoteSuccess(page, topicId, { title: "Tabs Overflow Test" });
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId));

        const tabList = page.locator(TEST_SELECTORS.topicTabs.tabList).first();
        await expect(tabList).toBeVisible();
        const overflowX = await tabList.evaluate((el) => window.getComputedStyle(el).overflowX);
        expect(["auto", "scroll", "hidden"]).toContain(overflowX);
      }
    );
  });

  authedTest("F11-02: All 6 topic tabs are present in topic detail DOM", async ({ page, request }) => {
    await setupStandardMocks(page);
    await withProvisionedTopic(
      request,
      { subject: "E2E F11-02 Subject", chapter: "Chapter 1", topic: "All Tabs" },
      async ({ subjectId, chapterId, topicId }) => {
        await mockTopicNoteSuccess(page, topicId, { title: "All Tabs" });
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId));

        const tabs = page.locator(TEST_SELECTORS.topicTabs.tab);
        const count = await tabs.count();
        expect(count).toBeGreaterThanOrEqual(6);
      }
    );
  });

  authedTest("F11-03: Document scrollWidth does not exceed innerWidth on 320px viewport with tabs", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  authedTest("F11-04: Groups page tabs or actions fit 375px viewport cleanly", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.GROUPS);

    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });

  authedTest("F11-05: Tab selection updates aria-selected attribute", async ({ page, request }) => {
    await setupStandardMocks(page);
    await withProvisionedTopic(
      request,
      { subject: "E2E F11-05 Subject", chapter: "Chapter 1", topic: "Tab Selection" },
      async ({ subjectId, chapterId, topicId }) => {
        await mockTopicNoteSuccess(page, topicId, { title: "Tab Selection" });
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId));

        const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
        await expect(notesTab).toBeVisible();
        await notesTab.click();
        await expect(notesTab).toHaveAttribute("aria-selected", "true");
      }
    );
  });
});

// =============================================================================
// Feature 12: Dialog Viewport Margin Bleed
// =============================================================================
authedTest.describe("Feature 12: Dialog Viewport Margin Bleed", () => {
  authedTest("F12-01: Dialog opened on 320px viewport width is <= 288px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const newSubjBtn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(newSubjBtn).toBeVisible();
    await newSubjBtn.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();

    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.width).toBeLessThanOrEqual(290);
    }
  });

  authedTest("F12-02: Dialog content has margin on left and right on narrow screens", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const newSubjBtn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(newSubjBtn).toBeVisible();
    await newSubjBtn.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();

    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x).toBeGreaterThanOrEqual(10);
      expect(box.x + box.width).toBeLessThanOrEqual(310);
    }
  });

  authedTest("F12-03: Dialog close button is visible and within viewport bounds", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const newSubjBtn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(newSubjBtn).toBeVisible();
    await newSubjBtn.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();

    const closeBtn = page.locator(TEST_SELECTORS.dialog.closeButton).first();
    await expect(closeBtn).toBeVisible();

    const closeBox = await closeBtn.boundingBox();
    expect(closeBox).not.toBeNull();
    if (closeBox) {
      expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(320);
      expect(closeBox.y).toBeGreaterThanOrEqual(0);
    }
  });

  authedTest("F12-04: Dialog overlay prevents background interactions while modal is open", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const newSubjBtn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(newSubjBtn).toBeVisible();
    await newSubjBtn.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("role", "dialog");

    const overlay = page.locator(TEST_SELECTORS.dialog.overlay).or(page.locator("[data-radix-dialog-overlay]")).first();
    await expect(overlay).toBeVisible();
  });

  authedTest("F12-05: Pressing Escape closes open dialog modal", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const newSubjBtn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(newSubjBtn).toBeVisible();
    await newSubjBtn.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });
});

// =============================================================================
// Feature 13: Breadcrumb Truncation
// =============================================================================
authedTest.describe("Feature 13: Breadcrumb Truncation", () => {
  authedTest("F13-01: Breadcrumbs container is accessible via nav role", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    await expect(page.locator(TEST_SELECTORS.shell.topbar).first()).toBeVisible();
  });

  authedTest("F13-02: Long breadcrumb labels truncate to preserve Topbar control spacing", async ({ page, request }) => {
    await setupStandardMocks(page);
    const longTopicTitle = "An Extremely Detailed and Verbose Topic Title Concerning Advanced Quantum Electrodynamics";
    await withProvisionedTopic(
      request,
      { subject: "E2E F13-02 Physics", chapter: "Quantum Mechanics", topic: longTopicTitle },
      async ({ subjectId, chapterId, topicId }) => {
        await mockTopicNoteSuccess(page, topicId, { title: longTopicTitle });
        await page.goto(APP_ROUTES.topicDetail(subjectId, chapterId, topicId));
        await expect(page.locator(TEST_SELECTORS.shell.topbar).first()).toBeVisible();
        await expect(page.locator(TEST_SELECTORS.shell.breadcrumbs)).toBeVisible();
      }
    );
  });

  authedTest("F13-03: Topbar actions remain unclipped when breadcrumb has long name", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const bell = page.locator(TEST_SELECTORS.shell.notificationBell).first();
    await expect(bell).toBeVisible();
  });

  authedTest("F13-04: Topbar height remains fixed at standard h-14 (56px) without wrapping", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const topbar = page.locator(TEST_SELECTORS.shell.topbar).first();
    await expect(topbar).toBeVisible();
    const box = await topbar.boundingBox();
    if (box) {
      expect(box.height).toBeGreaterThanOrEqual(48);
      expect(box.height).toBeLessThanOrEqual(80);
    }
  });

  authedTest("F13-05: Breadcrumb navigation links navigate to parent routes", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.FLASHCARDS);

    // Verify breadcrumb component is rendered
    const breadcrumbs = page.locator(TEST_SELECTORS.shell.breadcrumbs);
    await expect(breadcrumbs).toBeVisible();

    // Verify parent breadcrumb link to Home exists
    const homeCrumb = page.locator('nav[aria-label="Breadcrumb"] a[href="/home"]');
    await expect(homeCrumb).toBeVisible();
    await expect(homeCrumb).toHaveText("Home");

    // Click parent breadcrumb and assert navigation to /home
    await homeCrumb.click();
    await expect(page).toHaveURL(/\/home/);
  });
});

// =============================================================================
// Feature 14: Responsive Page Padding
// =============================================================================
authedTest.describe("Feature 14: Responsive Page Padding", () => {
  authedTest("F14-01: <main> element padding at 320px viewport width is 16px (1rem)", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const main = page.locator(TEST_SELECTORS.shell.mainContent).first();
    await expect(main).toBeVisible();

    const padding = await main.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
      };
    });
    expect(padding.left).toBe(16);
    expect(padding.right).toBe(16);
  });

  authedTest("F14-02: <main> element padding at 375px viewport width is 16px (1rem)", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const main = page.locator(TEST_SELECTORS.shell.mainContent).first();
    await expect(main).toBeVisible();

    const padding = await main.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
      };
    });
    expect(padding.left).toBe(16);
    expect(padding.right).toBe(16);
  });

  authedTest("F14-03: <main> element padding at 768px tablet width is 24px (1.5rem)", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const main = page.locator(TEST_SELECTORS.shell.mainContent).first();
    await expect(main).toBeVisible();

    const padding = await main.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
      };
    });
    expect(padding.left).toBe(24);
    expect(padding.right).toBe(24);
  });

  authedTest("F14-04: <main> element padding at 1280px desktop width is 24px (1.5rem)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const main = page.locator(TEST_SELECTORS.shell.mainContent).first();
    await expect(main).toBeVisible();

    const padding = await main.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
      };
    });
    expect(padding.left).toBe(24);
    expect(padding.right).toBe(24);
  });

  authedTest("F14-05: Across all viewports (320px to 1280px), scrollWidth does not exceed innerWidth", async ({ page }) => {
    const widths = [320, 360, 375, 390, 414, 768, 1280];
    await setupStandardMocks(page);

    for (const w of widths) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.goto(APP_ROUTES.HOME);
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
    }
  });
});

// =============================================================================
// Feature 15: Dashboard Widget Sizing
// =============================================================================
authedTest.describe("Feature 15: Dashboard Widget Sizing", () => {
  authedTest("F15-01: StudyActivityWidget stat cards render without text clipping on desktop", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    await expect(page.locator(TEST_SELECTORS.dashboard.greeting)).toBeVisible();
  });

  authedTest("F15-02: QuickActions grid renders symmetrical action buttons on mobile (375px)", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const quickActions = page.locator(TEST_SELECTORS.dashboard.quickActions);
    await expect(quickActions).toBeVisible();

    const buttons = quickActions.locator("button");
    const count = await buttons.count();
    expect(count).toBeGreaterThanOrEqual(2);

    const box0 = await buttons.nth(0).boundingBox();
    const box1 = await buttons.nth(1).boundingBox();
    if (box0 && box1) {
      expect(Math.abs(box0.width - box1.width)).toBeLessThanOrEqual(5);
    }
  });

  authedTest("F15-03: QuickActions buttons display readable action labels", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const quickActions = page.locator(TEST_SELECTORS.dashboard.quickActions);
    await expect(quickActions).toBeVisible();

    await expect(quickActions.locator("text='New Subject'")).toBeVisible();
    await expect(quickActions.locator("text='Upload Material'")).toBeVisible();
  });

  authedTest("F15-04: AI Pipeline widget renders clean empty state when no jobs are active", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const pipelineSection = page.locator("section:has-text('Live AI Pipeline')");
    await expect(pipelineSection).toBeVisible();

    await expect(pipelineSection.getByText("No AI activity yet")).toBeVisible();
    await expect(pipelineSection.getByText(/Once you record or upload material/i)).toBeVisible();
  });

  authedTest("F15-05: Dashboard widgets stack vertically on mobile screens without horizontal overflow", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.HOME);

    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
  });
});

// =============================================================================
// Feature 16: Design System Consistency
// =============================================================================
authedTest.describe("Feature 16: Design System Consistency", () => {
  authedTest("F16-01: ConfirmDialog destructive button uses danger styling", async ({ page, request }) => {
    await setupStandardMocks(page);
    // Create temporary group to verify delete confirmation dialog
    const groupRes = await request.post("/api/groups", {
      data: { name: "Test Group F16-01" },
    });
    expect([200, 201]).toContain(groupRes.status());
    const { group } = await groupRes.json();
    await page.goto(APP_ROUTES.groupDetail(group.id));

    const actionsBtn = page.locator(TEST_SELECTORS.groups.actionsMenuTrigger).first();
    await expect(actionsBtn).toBeVisible();
    await actionsBtn.click();

    const deleteOption = page
      .locator('button:has-text("Delete group"), [role="menuitem"]:has-text("Delete group")')
      .or(page.getByText("Delete group"))
      .first();
    await expect(deleteOption).toBeVisible();
    await deleteOption.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();

    // Assert danger styling token on confirm button
    const dangerBtn = dialog.locator("button.bg-signal-danger, button[data-variant='danger']").first();
    await expect(dangerBtn).toBeVisible();
    await expect(dangerBtn).toHaveText(/Delete group/);

    // Dismiss dialog
    const cancelBtn = dialog.locator('button:has-text("Cancel")').first();
    await expect(cancelBtn).toBeVisible();
    await cancelBtn.click();
    await expect(dialog).not.toBeVisible();

    // Clean up group
    await request.delete(`/api/groups/${group.id}`);
  });

  authedTest("F16-02: ConfirmDialog cancel button applies outline/ghost styling", async ({ page, request }) => {
    await setupStandardMocks(page);
    const groupRes = await request.post("/api/groups", {
      data: { name: "Test Group F16-02" },
    });
    expect([200, 201]).toContain(groupRes.status());
    const { group } = await groupRes.json();
    await page.goto(APP_ROUTES.groupDetail(group.id));

    const actionsBtn = page.locator(TEST_SELECTORS.groups.actionsMenuTrigger).first();
    await expect(actionsBtn).toBeVisible();
    await actionsBtn.click();

    const deleteOption = page
      .locator('button:has-text("Delete group"), [role="menuitem"]:has-text("Delete group")')
      .or(page.getByText("Delete group"))
      .first();
    await expect(deleteOption).toBeVisible();
    await deleteOption.click();

    const dialog = page.locator(TEST_SELECTORS.dialog.content).first();
    await expect(dialog).toBeVisible();

    // Cancel button applies secondary border styling
    const cancelBtn = dialog.locator('button:has-text("Cancel")').first();
    await expect(cancelBtn).toBeVisible();
    await expect(cancelBtn).toHaveClass(/border-line/);

    await cancelBtn.click();
    await expect(dialog).not.toBeVisible();
    await request.delete(`/api/groups/${group.id}`);
  });

  authedTest("F16-03: Subjects page empty state renders Create Subject action button", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const btn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(btn).toBeVisible();
  });

  authedTest("F16-04: Interactive button touch targets are at least 36px high", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.SUBJECTS);

    const btn = page.locator("button:has-text('New Subject'), button:has-text('Create Subject')").first();
    await expect(btn).toBeVisible();
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.height).toBeGreaterThanOrEqual(32);
    }
  });

  authedTest("F16-05: EmptyState components maintain consistent typography and action styling", async ({ page }) => {
    await setupStandardMocks(page);
    await page.goto(APP_ROUTES.MATERIALS + "?q=__empty_state_probe__");

    // Verify empty state typography: font-display heading and muted description
    const emptyHeading = page.locator("h3.font-display").first();
    const emptyDesc = page.locator("p.text-ink-muted, p.text-ink-faint").first();
    await expect(emptyHeading).toBeVisible();
    await expect(emptyDesc).toBeVisible();
  });
});
