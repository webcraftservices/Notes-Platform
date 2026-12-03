/**
 * Authoritative Server-Side Monetization Product Catalog for Zenote.
 *
 * All product identifiers, INR prices (in paise), durations, quotas, and
 * entitlement rules live here. Client code MUST only submit approved
 * `productId` strings — never prices, durations, or quota amounts.
 *
 * Product definitions are versioned (`CATALOG_VERSION`) so historical
 * `PurchaseOrder` and `EntitlementBucket` rows remain traceable to the
 * exact commercial terms under which they were purchased.
 */

import type {
  BillingProductKind,
  EntitlementResourceType,
  PlanTier,
} from "@prisma/client";

export const CATALOG_VERSION = "2026-12-01.v1" as const;
export const BILLING_CURRENCY = "INR" as const;

export const MB = 1024 * 1024;
export const GB = 1024 * 1024 * 1024;
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export type CanonicalPlanTier = "FREE" | "PLUS" | "PRO";
export type BillingInterval = "month" | "year";
export type SemanticSearchTier = "LIMITED" | "ENHANCED" | "HIGHER";
export type AIMaterialQaTier = "LIMITED" | "INCLUDED";
export type LearningAnalyticsTier = "BASIC" | "INCLUDED" | "ADVANCED";
export type ProcessingPriorityTier = "NONE" | "STANDARD" | "PRIORITY";

export type SubscriptionProductId =
  | "sub_free"
  | "sub_plus_monthly"
  | "sub_plus_annual"
  | "sub_pro_monthly"
  | "sub_pro_annual";

export type ExamPackProductId =
  | "exam_sprint_3d"
  | "exam_prep_7d"
  | "exam_revision_14d";

export type TranscriptionPackProductId =
  | "transcription_3h"
  | "transcription_10h"
  | "transcription_25h";

export type BillingProductId =
  | SubscriptionProductId
  | ExamPackProductId
  | TranscriptionPackProductId;

export interface SubscriptionPlanSpec {
  tier: CanonicalPlanTier;
  label: string;
  tagline: string;
  monthlyPriceInr: number;
  monthlyPricePaise: number;
  annualPriceInr: number | null;
  annualPricePaise: number | null;
  maxActiveSubjects: number | null; // null = Unlimited (subject to fair-use guard)
  maxTopicsTotal: number | null;
  maxSavedNotes: number | null;
  materialsPerMonth: number;
  maxFileSizeBytes: number;
  aiNoteGenerationsPerMonth: number;
  aiTutorMessagesPerMonth: number;
  aiQuizzesPerMonth: number;
  flashcardBatchesPerMonth: number;
  flashcardReviewsUnlimited: true;
  transcriptionMinutesPerMonth: number;
  transcriptionSecondsPerMonth: number;
  storageBytes: number;
  maxGroupsJoined: number;
  semanticSearchTier: SemanticSearchTier;
  semanticSearchesPerMonth: number;
  aiMaterialQaTier: AIMaterialQaTier;
  aiMaterialQaMessagesPerMonth: number;
  learningAnalyticsTier: LearningAnalyticsTier;
  priorityProcessing: ProcessingPriorityTier;
  googleDriveSync: boolean;
  /** Fair-use anti-abuse ceilings for "Unlimited*" structural entities */
  fairUseMaxSubjects: number;
  fairUseMaxTopics: number;
  fairUseMaxSavedNotes: number;
}

export const SUBSCRIPTION_PLAN_SPECS: Record<CanonicalPlanTier, SubscriptionPlanSpec> = {
  FREE: {
    tier: "FREE",
    label: "Free",
    tagline: "Start organizing subjects, notes, and lectures for free.",
    monthlyPriceInr: 0,
    monthlyPricePaise: 0,
    annualPriceInr: null,
    annualPricePaise: null,
    maxActiveSubjects: 5,
    maxTopicsTotal: 50,
    maxSavedNotes: 100,
    materialsPerMonth: 20,
    maxFileSizeBytes: 25 * MB,
    aiNoteGenerationsPerMonth: 10,
    aiTutorMessagesPerMonth: 30,
    aiQuizzesPerMonth: 15,
    flashcardBatchesPerMonth: 10,
    flashcardReviewsUnlimited: true,
    transcriptionMinutesPerMonth: 180, // 3 hours/month
    transcriptionSecondsPerMonth: 180 * 60,
    storageBytes: 500 * MB,
    maxGroupsJoined: 2,
    semanticSearchTier: "LIMITED",
    semanticSearchesPerMonth: 30,
    aiMaterialQaTier: "LIMITED",
    aiMaterialQaMessagesPerMonth: 15,
    learningAnalyticsTier: "BASIC",
    priorityProcessing: "NONE",
    googleDriveSync: false,
    fairUseMaxSubjects: 5,
    fairUseMaxTopics: 50,
    fairUseMaxSavedNotes: 100,
  },
  PLUS: {
    tier: "PLUS",
    label: "Plus",
    tagline: "Expanded AI study tools, 10h transcription, and 5 GB storage.",
    monthlyPriceInr: 149,
    monthlyPricePaise: 14900,
    annualPriceInr: 1199,
    annualPricePaise: 119900,
    maxActiveSubjects: null,
    maxTopicsTotal: null,
    maxSavedNotes: null,
    materialsPerMonth: 100,
    maxFileSizeBytes: 100 * MB,
    aiNoteGenerationsPerMonth: 40,
    aiTutorMessagesPerMonth: 300,
    aiQuizzesPerMonth: 30,
    flashcardBatchesPerMonth: 30,
    flashcardReviewsUnlimited: true,
    transcriptionMinutesPerMonth: 600, // 10 hours/month
    transcriptionSecondsPerMonth: 600 * 60,
    storageBytes: 5 * GB,
    maxGroupsJoined: 5,
    semanticSearchTier: "ENHANCED",
    semanticSearchesPerMonth: 300,
    aiMaterialQaTier: "INCLUDED",
    aiMaterialQaMessagesPerMonth: 300,
    learningAnalyticsTier: "INCLUDED",
    priorityProcessing: "STANDARD",
    googleDriveSync: true,
    fairUseMaxSubjects: 500,
    fairUseMaxTopics: 5000,
    fairUseMaxSavedNotes: 5000,
  },
  PRO: {
    tier: "PRO",
    label: "Pro",
    tagline: "Maximum study capacity, 15h transcription, 20 GB storage, and priority processing.",
    monthlyPriceInr: 299,
    monthlyPricePaise: 29900,
    annualPriceInr: 2499,
    annualPricePaise: 249900,
    maxActiveSubjects: null,
    maxTopicsTotal: null,
    maxSavedNotes: null,
    materialsPerMonth: 300,
    maxFileSizeBytes: 200 * MB,
    aiNoteGenerationsPerMonth: 100,
    aiTutorMessagesPerMonth: 1000,
    aiQuizzesPerMonth: 100,
    flashcardBatchesPerMonth: 100,
    flashcardReviewsUnlimited: true,
    transcriptionMinutesPerMonth: 900, // 15 hours/month
    transcriptionSecondsPerMonth: 900 * 60,
    storageBytes: 20 * GB,
    maxGroupsJoined: 10,
    semanticSearchTier: "HIGHER",
    semanticSearchesPerMonth: 1500,
    aiMaterialQaTier: "INCLUDED",
    aiMaterialQaMessagesPerMonth: 1000,
    learningAnalyticsTier: "ADVANCED",
    priorityProcessing: "PRIORITY",
    googleDriveSync: true,
    fairUseMaxSubjects: 2000,
    fairUseMaxTopics: 20000,
    fairUseMaxSavedNotes: 20000,
  },
};

export interface CatalogProductDefinition {
  id: BillingProductId;
  catalogVersion: string;
  kind: BillingProductKind;
  name: string;
  description: string;
  priceInr: number;
  amountPaise: number;
  currency: "INR";
  autoRenew: boolean;
  planTier?: CanonicalPlanTier;
  billingInterval?: BillingInterval;
  durationMs?: number | null;
  durationLabel?: string;
  grants: Partial<Record<EntitlementResourceType, number>>;
  includesTranscription: boolean;
  unlocksSubscriptionFeatures: boolean;
  unlimitedFlashcardReviews: boolean;
  notes?: string;
}

export const PRODUCT_CATALOG: Record<BillingProductId, CatalogProductDefinition> = {
  sub_free: {
    id: "sub_free",
    catalogVersion: CATALOG_VERSION,
    kind: "SUBSCRIPTION",
    name: "Zenote Free",
    description: "Free plan with monthly baseline quotas.",
    priceInr: 0,
    amountPaise: 0,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    planTier: "FREE",
    billingInterval: "month",
    durationMs: null,
    durationLabel: "Monthly cycle",
    grants: getSubscriptionMonthlyGrants("FREE"),
    includesTranscription: true,
    unlocksSubscriptionFeatures: true,
    unlimitedFlashcardReviews: true,
  },
  sub_plus_monthly: {
    id: "sub_plus_monthly",
    catalogVersion: CATALOG_VERSION,
    kind: "SUBSCRIPTION",
    name: "Zenote Plus (Monthly)",
    description: "₹149/month. Billed monthly. Monthly quota reset.",
    priceInr: 149,
    amountPaise: 14900,
    currency: BILLING_CURRENCY,
    autoRenew: true,
    planTier: "PLUS",
    billingInterval: "month",
    durationMs: null,
    durationLabel: "1 month (auto-renews)",
    grants: getSubscriptionMonthlyGrants("PLUS"),
    includesTranscription: true,
    unlocksSubscriptionFeatures: true,
    unlimitedFlashcardReviews: true,
  },
  sub_plus_annual: {
    id: "sub_plus_annual",
    catalogVersion: CATALOG_VERSION,
    kind: "SUBSCRIPTION",
    name: "Zenote Plus (Annual)",
    description: "₹1,199/year billed upfront. Monthly entitlement cycles for 12 months.",
    priceInr: 1199,
    amountPaise: 119900,
    currency: BILLING_CURRENCY,
    autoRenew: true,
    planTier: "PLUS",
    billingInterval: "year",
    durationMs: null,
    durationLabel: "12 months upfront (monthly quota cycles)",
    grants: getSubscriptionMonthlyGrants("PLUS"),
    includesTranscription: true,
    unlocksSubscriptionFeatures: true,
    unlimitedFlashcardReviews: true,
    notes: "Charged ₹1,199 upfront. Quotas reset every month; unused monthly quotas do not roll over.",
  },
  sub_pro_monthly: {
    id: "sub_pro_monthly",
    catalogVersion: CATALOG_VERSION,
    kind: "SUBSCRIPTION",
    name: "Zenote Pro (Monthly)",
    description: "₹299/month. Billed monthly. Monthly quota reset.",
    priceInr: 299,
    amountPaise: 29900,
    currency: BILLING_CURRENCY,
    autoRenew: true,
    planTier: "PRO",
    billingInterval: "month",
    durationMs: null,
    durationLabel: "1 month (auto-renews)",
    grants: getSubscriptionMonthlyGrants("PRO"),
    includesTranscription: true,
    unlocksSubscriptionFeatures: true,
    unlimitedFlashcardReviews: true,
  },
  sub_pro_annual: {
    id: "sub_pro_annual",
    catalogVersion: CATALOG_VERSION,
    kind: "SUBSCRIPTION",
    name: "Zenote Pro (Annual)",
    description: "₹2,499/year billed upfront. Monthly entitlement cycles for 12 months.",
    priceInr: 2499,
    amountPaise: 249900,
    currency: BILLING_CURRENCY,
    autoRenew: true,
    planTier: "PRO",
    billingInterval: "year",
    durationMs: null,
    durationLabel: "12 months upfront (monthly quota cycles)",
    grants: getSubscriptionMonthlyGrants("PRO"),
    includesTranscription: true,
    unlocksSubscriptionFeatures: true,
    unlimitedFlashcardReviews: true,
    notes: "Charged ₹2,499 upfront. Quotas reset every month; unused monthly quotas do not roll over.",
  },

  // One-time Exam Packages (strictly additive resource buckets; NO transcription, NO Plus/Pro unlock)
  exam_sprint_3d: {
    id: "exam_sprint_3d",
    catalogVersion: CATALOG_VERSION,
    kind: "EXAM_PACK",
    name: "3-Day Exam Sprint",
    description: "One-time 72-hour exam boost. Additive AI & upload quotas; no transcription or subscription unlock.",
    priceInr: 79,
    amountPaise: 7900,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    durationMs: 72 * HOUR_MS, // Exactly 72 hours
    durationLabel: "72 hours",
    grants: {
      AI_NOTE: 10,
      AI_TUTOR: 30,
      AI_QUIZ: 10,
      FLASHCARD_BATCH: 10,
      MATERIAL_UPLOAD: 10,
    },
    includesTranscription: false,
    unlocksSubscriptionFeatures: false,
    unlimitedFlashcardReviews: true,
  },
  exam_prep_7d: {
    id: "exam_prep_7d",
    catalogVersion: CATALOG_VERSION,
    kind: "EXAM_PACK",
    name: "7-Day Exam Prep",
    description: "One-time 7-day exam boost. Additive AI & upload quotas; no transcription or subscription unlock.",
    priceInr: 149,
    amountPaise: 14900,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    durationMs: 7 * DAY_MS, // Exactly 7 days
    durationLabel: "7 days",
    grants: {
      AI_NOTE: 25,
      AI_TUTOR: 100,
      AI_QUIZ: 20,
      FLASHCARD_BATCH: 20,
      MATERIAL_UPLOAD: 30,
    },
    includesTranscription: false,
    unlocksSubscriptionFeatures: false,
    unlimitedFlashcardReviews: true,
  },
  exam_revision_14d: {
    id: "exam_revision_14d",
    catalogVersion: CATALOG_VERSION,
    kind: "EXAM_PACK",
    name: "14-Day Revision Pack",
    description: "One-time 14-day revision boost. Additive AI & upload quotas; no transcription or subscription unlock.",
    priceInr: 249,
    amountPaise: 24900,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    durationMs: 14 * DAY_MS, // Exactly 14 days
    durationLabel: "14 days",
    grants: {
      AI_NOTE: 50,
      AI_TUTOR: 200,
      AI_QUIZ: 30,
      FLASHCARD_BATCH: 30,
      MATERIAL_UPLOAD: 50,
    },
    includesTranscription: false,
    unlocksSubscriptionFeatures: false,
    unlimitedFlashcardReviews: true,
  },

  // One-time Transcription Packages (transcription capacity only; never expires under approved policy)
  transcription_3h: {
    id: "transcription_3h",
    catalogVersion: CATALOG_VERSION,
    kind: "TRANSCRIPTION_PACK",
    name: "3-Hour Transcription Pack",
    description: "180 minutes of transcription capacity. Does not expire. Does not include AI generation credits.",
    priceInr: 49,
    amountPaise: 4900,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    durationMs: null,
    durationLabel: "Does not expire",
    grants: {
      TRANSCRIPTION_SECONDS: 180 * 60, // 10,800 seconds
    },
    includesTranscription: true,
    unlocksSubscriptionFeatures: false,
    unlimitedFlashcardReviews: false,
  },
  transcription_10h: {
    id: "transcription_10h",
    catalogVersion: CATALOG_VERSION,
    kind: "TRANSCRIPTION_PACK",
    name: "10-Hour Transcription Pack",
    description: "600 minutes of transcription capacity. Does not expire. Does not include AI generation credits.",
    priceInr: 149,
    amountPaise: 14900,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    durationMs: null,
    durationLabel: "Does not expire",
    grants: {
      TRANSCRIPTION_SECONDS: 600 * 60, // 36,000 seconds
    },
    includesTranscription: true,
    unlocksSubscriptionFeatures: false,
    unlimitedFlashcardReviews: false,
  },
  transcription_25h: {
    id: "transcription_25h",
    catalogVersion: CATALOG_VERSION,
    kind: "TRANSCRIPTION_PACK",
    name: "25-Hour Transcription Pack",
    description: "1,500 minutes of transcription capacity. Does not expire. Does not include AI generation credits.",
    priceInr: 499,
    amountPaise: 49900,
    currency: BILLING_CURRENCY,
    autoRenew: false,
    durationMs: null,
    durationLabel: "Does not expire",
    grants: {
      TRANSCRIPTION_SECONDS: 1500 * 60, // 90,000 seconds
    },
    includesTranscription: true,
    unlocksSubscriptionFeatures: false,
    unlimitedFlashcardReviews: false,
  },
};

export function getSubscriptionMonthlyGrants(
  tier: CanonicalPlanTier
): Partial<Record<EntitlementResourceType, number>> {
  const spec = SUBSCRIPTION_PLAN_SPECS[tier];
  return {
    AI_NOTE: spec.aiNoteGenerationsPerMonth,
    AI_TUTOR: spec.aiTutorMessagesPerMonth,
    AI_QUIZ: spec.aiQuizzesPerMonth,
    FLASHCARD_BATCH: spec.flashcardBatchesPerMonth,
    TRANSCRIPTION_SECONDS: spec.transcriptionSecondsPerMonth,
    MATERIAL_UPLOAD: spec.materialsPerMonth,
    AI_MATERIAL_QA: spec.aiMaterialQaMessagesPerMonth,
    SEMANTIC_SEARCH: spec.semanticSearchesPerMonth,
  };
}

/** Maps legacy PlanTier enum values safely to canonical Zenote tiers. */
export function normalizeToCanonicalPlanTier(
  tier: PlanTier | string | null | undefined
): CanonicalPlanTier {
  switch ((tier ?? "FREE").toString().toUpperCase()) {
    case "PLUS":
    case "STUDENT":
      return "PLUS";
    case "PRO":
    case "TEAM":
    case "INSTITUTION":
      return "PRO";
    case "FREE":
    default:
      return "FREE";
  }
}

export function getSubscriptionProductId(
  tier: Exclude<CanonicalPlanTier, "FREE">,
  interval: BillingInterval
): SubscriptionProductId {
  if (tier === "PLUS") {
    return interval === "year" ? "sub_plus_annual" : "sub_plus_monthly";
  }
  return interval === "year" ? "sub_pro_annual" : "sub_pro_monthly";
}

export function getProductById(productId: string): CatalogProductDefinition | null {
  if (Object.prototype.hasOwnProperty.call(PRODUCT_CATALOG, productId)) {
    return PRODUCT_CATALOG[productId as BillingProductId];
  }
  return null;
}

export function isPaidSubscriptionProduct(product: CatalogProductDefinition): boolean {
  return product.kind === "SUBSCRIPTION" && product.amountPaise > 0;
}

export function listSubscriptionProducts(): CatalogProductDefinition[] {
  return [
    PRODUCT_CATALOG.sub_free,
    PRODUCT_CATALOG.sub_plus_monthly,
    PRODUCT_CATALOG.sub_plus_annual,
    PRODUCT_CATALOG.sub_pro_monthly,
    PRODUCT_CATALOG.sub_pro_annual,
  ];
}

export function listExamPackProducts(): CatalogProductDefinition[] {
  return [
    PRODUCT_CATALOG.exam_sprint_3d,
    PRODUCT_CATALOG.exam_prep_7d,
    PRODUCT_CATALOG.exam_revision_14d,
  ];
}

export function listTranscriptionPackProducts(): CatalogProductDefinition[] {
  return [
    PRODUCT_CATALOG.transcription_3h,
    PRODUCT_CATALOG.transcription_10h,
    PRODUCT_CATALOG.transcription_25h,
  ];
}

export const PLAN_RANK: Record<CanonicalPlanTier, number> = {
  FREE: 0,
  PLUS: 1,
  PRO: 2,
};

/**
 * Historical catalog registry so past purchases remain resolvable even after
 * future catalog versions are introduced.
 */
export const HISTORICAL_CATALOGS: Record<string, Record<string, CatalogProductDefinition>> = {
  [CATALOG_VERSION]: PRODUCT_CATALOG,
};

export function resolveProductSnapshot(
  productId: string,
  version: string = CATALOG_VERSION
): CatalogProductDefinition | null {
  const versioned = HISTORICAL_CATALOGS[version];
  if (versioned && Object.prototype.hasOwnProperty.call(versioned, productId)) {
    return versioned[productId] ?? null;
  }
  return getProductById(productId);
}
