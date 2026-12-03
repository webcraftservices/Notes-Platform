import { test, expect } from "@playwright/test";

test.describe("Billing & Monetization Catalog & Test-Mode UI E2E (Browser Verification)", () => {
  test("renders authoritative INR catalog, monthly/annual disclosure toggle, exam packs, and transcription packs", async ({
    page,
  }) => {
    await page.goto("/pricing", { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { name: /Study without surprise bills/i })).toBeVisible();
    await expect(page.getByTestId("pricing-subscriptions")).toBeVisible();
    await expect(page.getByTestId("razorpay-test-mode-badge")).toBeVisible();

    // Monthly default pricing
    await expect(page.getByText("₹0", { exact: true })).toBeVisible();
    await expect(page.getByText("₹149", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("₹299", { exact: true })).toBeVisible();

    // Annual upfront toggle & monthly entitlement cycle disclosure
    await page.getByRole("button", { name: /Annual \(upfront\)/i }).click();
    await expect(page.getByText("₹1,199", { exact: true })).toBeVisible();
    await expect(page.getByText(/Charged ₹1,199 upfront today/i)).toBeVisible();
    await expect(page.getByText("₹2,499", { exact: true })).toBeVisible();
    await expect(page.getByText(/Charged ₹2,499 upfront today/i)).toBeVisible();
    await expect(
      page.getByText(/billed upfront for 12 months and reset quotas every month/i)
    ).toBeVisible();

    // Exam Packs section (INR 79 / 149 / 249 + restriction notice)
    const examSection = page.getByTestId("pricing-exam-packs");
    await expect(examSection.getByRole("heading", { name: "3-Day Exam Sprint" })).toBeVisible();
    await expect(examSection.getByText("₹79", { exact: true })).toBeVisible();
    await expect(examSection.getByRole("heading", { name: "7-Day Exam Prep" })).toBeVisible();
    await expect(examSection.getByText("₹149", { exact: true })).toBeVisible();
    await expect(examSection.getByRole("heading", { name: "14-Day Revision Pack" })).toBeVisible();
    await expect(examSection.getByText("₹249", { exact: true })).toBeVisible();

    // Transcription Packs section (INR 49 / 149 / 499)
    const txSection = page.getByTestId("pricing-transcription-packs");
    await expect(txSection.getByRole("heading", { name: "3-Hour Transcription Pack" })).toBeVisible();
    await expect(txSection.getByText("₹49", { exact: true })).toBeVisible();
    await expect(txSection.getByRole("heading", { name: "10-Hour Transcription Pack" })).toBeVisible();
    await expect(txSection.getByText("₹149", { exact: true })).toBeVisible();
    await expect(txSection.getByRole("heading", { name: "25-Hour Transcription Pack" })).toBeVisible();
    await expect(txSection.getByText("₹499", { exact: true })).toBeVisible();

    // Policy notice confirms refunds are unavailable and no refund controls are exposed
    await expect(page.getByTestId("pricing-policy-notice")).toContainText(
      /Refunds are currently unavailable/i
    );
    await expect(page.getByRole("button", { name: /request refund|issue refund/i })).toHaveCount(0);

    // Never leaks Razorpay secrets into DOM
    const bodyHtml = await page.content();
    expect(bodyHtml).not.toContain("RAZORPAY_KEY_SECRET");
    expect(bodyHtml).not.toContain("RAZORPAY_WEBHOOK_SECRET");
  });

  test("redirects unauthenticated purchase click safely to sign-in and avoids horizontal overflow on mobile", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/pricing", { waitUntil: "networkidle" });

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const clientWidth = await page.evaluate(() => document.documentElement.clientWidth);
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);

    const chooseBtn = page.getByRole("button", { name: /Choose Plus|Get Plus|Buy|Upgrade/i }).first();
    await chooseBtn.click();
    await expect(page).toHaveURL(/\/sign-in\?callbackUrl=%2Fpricing/);
  });
});
