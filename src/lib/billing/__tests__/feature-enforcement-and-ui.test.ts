import React from "react";
(globalThis as unknown as { React: typeof React }).React = React;
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const dbMocks = vi.hoisted(() => ({
  subscription: { findUnique: vi.fn() },
  subject: { count: vi.fn() },
  topic: { count: vi.fn() },
  note: { count: vi.fn() },
  groupMember: { count: vi.fn() },
  material: { aggregate: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: dbMocks }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import {
  assertCanCreateSavedNote,
  assertCanCreateSubject,
  assertCanCreateTopic,
  assertCanJoinOrCreateGroup,
  StructuralLimitExceededError,
} from "@/lib/billing/structural-limits";
import { PricingCatalogView } from "@/components/billing/pricing-catalog-view";
import { QuotaExhaustedNotice } from "@/components/billing/quota-exhausted-notice";
import { AdminBillingPanel } from "@/components/admin/admin-billing-panel";
import { BillingPanel } from "@/components/settings/billing-panel";
import { CATALOG_VERSION, listExamPackProducts, listSubscriptionProducts, listTranscriptionPackProducts, SUBSCRIPTION_PLAN_SPECS } from "@/lib/billing/catalog";
import { getPlanLimits } from "@/lib/plans";

describe("Structural Limits Enforcement & Monetization UI Views", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("enforces Free limits for active subjects (5), topics (50), saved notes (100), and groups (2), while Plus/Pro allow higher limits", async () => {
    dbMocks.subscription.findUnique.mockResolvedValue({ plan: "FREE", status: "ACTIVE" });

    dbMocks.subject.count.mockResolvedValue(5);
    await expect(assertCanCreateSubject("user-1")).rejects.toThrow(StructuralLimitExceededError);
    dbMocks.subject.count.mockResolvedValue(4);
    await expect(assertCanCreateSubject("user-1")).resolves.toBeUndefined();

    dbMocks.topic.count.mockResolvedValue(50);
    await expect(assertCanCreateTopic("user-1")).rejects.toThrow(StructuralLimitExceededError);

    dbMocks.note.count.mockResolvedValue(100);
    await expect(assertCanCreateSavedNote("user-1")).rejects.toThrow(StructuralLimitExceededError);

    dbMocks.groupMember.count.mockResolvedValue(2);
    await expect(assertCanJoinOrCreateGroup("user-1")).rejects.toThrow(StructuralLimitExceededError);

    // PLUS allows up to 5 groups & unlimited* subjects/topics/notes
    dbMocks.subscription.findUnique.mockResolvedValue({ plan: "PLUS", status: "ACTIVE" });
    dbMocks.subject.count.mockResolvedValue(120);
    await expect(assertCanCreateSubject("user-1")).resolves.toBeUndefined();
    dbMocks.groupMember.count.mockResolvedValue(4);
    await expect(assertCanJoinOrCreateGroup("user-1")).resolves.toBeUndefined();
    dbMocks.groupMember.count.mockResolvedValue(5);
    await expect(assertCanJoinOrCreateGroup("user-1")).rejects.toThrow(StructuralLimitExceededError);

    // PRO allows up to 10 groups
    dbMocks.subscription.findUnique.mockResolvedValue({ plan: "PRO", status: "ACTIVE" });
    dbMocks.groupMember.count.mockResolvedValue(9);
    await expect(assertCanJoinOrCreateGroup("user-1")).resolves.toBeUndefined();
    dbMocks.groupMember.count.mockResolvedValue(10);
    await expect(assertCanJoinOrCreateGroup("user-1")).rejects.toThrow(StructuralLimitExceededError);
  });

  it("renders PricingCatalogView with 3 separate sections, INR prices, annual upfront disclosure, and pack disclaimers", () => {
    const html = renderToStaticMarkup(
      React.createElement(PricingCatalogView, {
        isAuthenticated: true,
        currentPlan: "FREE",
        gatewayConfigured: true,
      })
    );

    expect(html).toContain("1. Subscription Plans");
    expect(html).toContain("2. One-Time Exam Packages");
    expect(html).toContain("3. One-Time Transcription Packs");
    expect(html).toContain("₹149");
    expect(html).toContain("₹299");
    expect(html).toContain("3-Day Exam Sprint");
    expect(html).toContain("7-Day Exam Prep");
    expect(html).toContain("14-Day Revision Pack");
    expect(html).toContain("3-Hour Transcription Pack");
    expect(html).toContain("Flashcard reviews:");
    expect(html).toContain("Unlimited");
    expect(html).toContain("Exam packages are <strong>not subscriptions</strong>");
  });

  it("renders QuotaExhaustedNotice, Comprehensive BillingPanel, and AdminBillingPanel cleanly", () => {
    const noticeHtml = renderToStaticMarkup(
      React.createElement(QuotaExhaustedNotice, {
        resourceLabel: "AI Quizzes",
        blockedAction: "Generate Quiz",
        availableCount: 0,
        eligibleBucketsRemaining: [{ name: "AI Tutor Messages", remaining: "14" }],
      })
    );
    expect(noticeHtml).toContain("AI Quizzes quota exhausted");
    expect(noticeHtml).toContain("No automatic charges");
    expect(noticeHtml).toContain("AI Tutor Messages");

    const zeroSummary = (resType: any) => ({
      resourceType: resType,
      totalAvailable: 10,
      subscriptionRemaining: 10,
      subscriptionInitial: 10,
      purchasedRemaining: 0,
      reservedTotal: 0,
      buckets: [],
    });

    const billingHtml = renderToStaticMarkup(
      React.createElement(BillingPanel, {
        initialSummary: {
          gatewayConfigured: false,
          activeProvider: "razorpay",
          razorpayKeyId: null,
          subscription: {
            plan: "FREE",
            canonicalPlan: "FREE",
            planLabel: "Free",
            status: "ACTIVE",
            provider: "razorpay",
            billingInterval: null,
            cancelAtPeriodEnd: false,
            pendingPlan: null,
            pendingBillingInterval: null,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            entitlementCycleStart: "2026-12-01T00:00:00.000Z",
            entitlementCycleEnd: "2027-01-01T00:00:00.000Z",
            graceUntil: null,
          },
          limits: getPlanLimits("FREE"),
          entitlements: {
            userId: "user-1",
            canonicalPlan: "FREE",
            rawPlan: "FREE",
            subscriptionStatus: "ACTIVE",
            billingInterval: null,
            entitlementCycleStart: "2026-12-01T00:00:00.000Z",
            entitlementCycleEnd: "2027-01-01T00:00:00.000Z",
            resources: {
              AI_NOTE: zeroSummary("AI_NOTE"),
              AI_TUTOR: zeroSummary("AI_TUTOR"),
              AI_QUIZ: zeroSummary("AI_QUIZ"),
              FLASHCARD_BATCH: zeroSummary("FLASHCARD_BATCH"),
              TRANSCRIPTION_SECONDS: zeroSummary("TRANSCRIPTION_SECONDS"),
              MATERIAL_UPLOAD: zeroSummary("MATERIAL_UPLOAD"),
              AI_MATERIAL_QA: zeroSummary("AI_MATERIAL_QA"),
              SEMANTIC_SEARCH: zeroSummary("SEMANTIC_SEARCH"),
            },
            activeExamPacks: [
              {
                purchaseOrderId: "po_1",
                productId: "exam_sprint_3d",
                name: "3-Day Exam Sprint",
                activatedAt: "2026-12-01T00:00:00.000Z",
                expiresAt: "2026-12-04T00:00:00.000Z",
                buckets: [],
              },
            ],
            transcriptionPacks: [
              {
                purchaseOrderId: "po_2",
                productId: "transcription_3h",
                name: "3-Hour Transcription Pack",
                activatedAt: "2026-12-01T00:00:00.000Z",
                initialMinutes: 180,
                remainingMinutes: 180,
                reservedMinutes: 0,
              },
            ],
          },
          storage: {
            usedBytes: 600 * 1024 * 1024,
            limitBytes: SUBSCRIPTION_PLAN_SPECS.FREE.storageBytes,
            remainingBytes: 0,
            percentUsed: 100,
            overLimit: true,
          },
          structuralCounts: {
            activeSubjects: 2,
            totalTopics: 10,
            savedNotes: 5,
            groupsJoined: 1,
          },
          catalog: {
            version: CATALOG_VERSION,
            currency: "INR",
            subscriptions: listSubscriptionProducts(),
            examPacks: listExamPackProducts(),
            transcriptionPacks: listTranscriptionPackProducts(),
          },
          billingHistory: {
            purchases: [],
            refunds: [],
            recentLedger: [],
          },
        },
      })
    );

    expect(billingHtml).toContain("Quota &amp; Entitlement Buckets");
    expect(billingHtml).toContain("3-Day Exam Sprint");
    expect(billingHtml).toContain("3-Hour Transcription Pack");
    expect(billingHtml).toContain("Storage over limit");
    expect(billingHtml).toContain("Flashcard Reviews: Unlimited");
    expect(billingHtml).toContain("Disputes &amp; Adjustments");
    expect(billingHtml).toContain("Refund initiation is currently unavailable");
    expect(billingHtml).not.toMatch(/request refund|issue refund/i);

    const adminHtml = renderToStaticMarkup(
      React.createElement(AdminBillingPanel, {
        initialData: {
          generatedAt: "2026-12-01T00:00:00.000Z",
          subscriptionsSummary: [],
          recentPurchases: [],
          recentRefunds: [],
          activeReservations: [],
          expiredBucketsCount: 3,
          inconsistentOrders: [],
          providerCost24h: {
            eventsCount: 12,
            estimatedCostUsd: 0.042,
            verifiedActualCostUsd: null,
            tokensInput: 10000,
            tokensOutput: 2500,
            audioSeconds: 300,
          },
          controls: [],
        },
      })
    );
    expect(adminHtml).toContain("24h Estimated Provider Cost");
    expect(adminHtml).toContain("Estimated unit rates");
    expect(adminHtml).toContain("EMERGENCY_DISABLE_AI");
    expect(adminHtml).toContain("Disputes &amp; Historical Refund Ledger (Read-Only)");
    expect(adminHtml).toContain("Application-initiated refunds are disabled under current billing policy");
    expect(adminHtml).not.toMatch(/issue refund/i);
  });
});
