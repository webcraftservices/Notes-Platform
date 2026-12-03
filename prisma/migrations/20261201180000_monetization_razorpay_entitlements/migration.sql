-- Zenote Monetization, Razorpay Billing, Independent Entitlement Buckets & Cost Ledger
-- Forward-only, additive, idempotent migration preserving all existing user/subscription/billing records.

-- 1. Extend existing enums safely
DO $$ BEGIN
  CREATE TYPE "PlatformRole" AS ENUM ('USER', 'BILLING_ADMIN', 'SUPER_ADMIN');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TYPE "PlanTier" ADD VALUE IF NOT EXISTS 'PLUS';
ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';
ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'PAUSED';

-- 2. Create new monetization enums safely
DO $$ BEGIN
  CREATE TYPE "BillingProductKind" AS ENUM ('SUBSCRIPTION', 'EXAM_PACK', 'TRANSCRIPTION_PACK');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "PurchaseOrderStatus" AS ENUM (
    'CREATED',
    'PAYMENT_PENDING',
    'PAYMENT_INITIATED',
    'PAYMENT_VERIFIED',
    'ENTITLEMENT_GRANT_PENDING',
    'ENTITLEMENT_GRANTED',
    'PAYMENT_FAILED',
    'CANCELLED',
    'REFUND_PENDING',
    'REFUND_COMPLETED',
    'PARTIALLY_REFUNDED',
    'DISPUTED',
    'CHARGEBACK',
    'RECONCILIATION_REQUIRED'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "PaymentTransactionStatus" AS ENUM (
    'INITIATED',
    'AUTHORIZED',
    'CAPTURED',
    'FAILED',
    'REFUND_PENDING',
    'REFUNDED',
    'PARTIALLY_REFUNDED',
    'DISPUTED',
    'CHARGEBACK'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "RefundKind" AS ENUM ('REFUND', 'PARTIAL_REFUND', 'CHARGEBACK', 'DISPUTE');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'PROCESSED', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "EntitlementResourceType" AS ENUM (
    'AI_NOTE',
    'AI_TUTOR',
    'AI_QUIZ',
    'FLASHCARD_BATCH',
    'TRANSCRIPTION_SECONDS',
    'MATERIAL_UPLOAD',
    'AI_MATERIAL_QA',
    'SEMANTIC_SEARCH'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "EntitlementSourceType" AS ENUM ('SUBSCRIPTION', 'EXAM_PACK', 'TRANSCRIPTION_PACK', 'ADMIN_GRANT');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "EntitlementBucketStatus" AS ENUM ('ACTIVE', 'EXHAUSTED', 'EXPIRED', 'REVOKED', 'FROZEN');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "QuotaReservationStatus" AS ENUM ('RESERVED', 'FINALIZED', 'RELEASED', 'EXPIRED', 'RECONCILE_REQUIRED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "LedgerEventType" AS ENUM (
    'PURCHASE_GRANT',
    'SUBSCRIPTION_GRANT',
    'RENEWAL_GRANT',
    'RESERVATION',
    'CONSUMPTION',
    'RELEASE',
    'EXPIRATION',
    'REFUND_ADJUSTMENT',
    'CHARGEBACK_ADJUSTMENT',
    'ADMIN_ADJUSTMENT',
    'RECONCILIATION',
    'RECOVERY'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "LedgerEntryStatus" AS ENUM ('APPLIED', 'PENDING', 'REVERSED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 3. Extend User with platformRole
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "platformRole" "PlatformRole" NOT NULL DEFAULT 'USER';

-- 4. Extend Subscription with provider, annual monthly cycle tracking, pending downgrade, and grace window
ALTER TABLE "Subscription"
  ADD COLUMN IF NOT EXISTS "provider" TEXT NOT NULL DEFAULT 'razorpay',
  ADD COLUMN IF NOT EXISTS "pendingPlan" "PlanTier",
  ADD COLUMN IF NOT EXISTS "pendingBillingInterval" TEXT,
  ADD COLUMN IF NOT EXISTS "entitlementCycleStart" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "entitlementCycleEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "graceUntil" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "paymentMethodType" TEXT,
  ADD COLUMN IF NOT EXISTS "lastPaymentId" TEXT,
  ADD COLUMN IF NOT EXISTS "lastReconciledAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "metadata" JSONB;

-- Preserve existing Stripe subscriptions from Phase 15
UPDATE "Subscription"
SET "provider" = 'stripe'
WHERE ("externalCustomerId" LIKE 'cus_%' OR ("externalPriceId" IS NOT NULL AND "externalPriceId" LIKE 'price_%'))
  AND "provider" = 'razorpay';

CREATE INDEX IF NOT EXISTS "Subscription_status_currentPeriodEnd_idx" ON "Subscription"("status", "currentPeriodEnd");

-- 5. Extend BillingWebhookEvent defaults & index
ALTER TABLE "BillingWebhookEvent" ALTER COLUMN "provider" SET DEFAULT 'razorpay';
CREATE INDEX IF NOT EXISTS "BillingWebhookEvent_provider_status_idx" ON "BillingWebhookEvent"("provider", "status");

-- 6. Create PurchaseOrder
CREATE TABLE IF NOT EXISTS "PurchaseOrder" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "subscriptionId" TEXT,
  "productId" TEXT NOT NULL,
  "catalogVersion" TEXT NOT NULL,
  "productKind" "BillingProductKind" NOT NULL,
  "billingInterval" TEXT,
  "amountPaise" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "status" "PurchaseOrderStatus" NOT NULL DEFAULT 'CREATED',
  "provider" TEXT NOT NULL DEFAULT 'razorpay',
  "providerOrderId" TEXT,
  "providerSubscriptionId" TEXT,
  "providerPaymentId" TEXT,
  "idempotencyKey" TEXT,
  "productSnapshot" JSONB NOT NULL,
  "metadata" JSONB,
  "verifiedAt" TIMESTAMP(3),
  "grantedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PurchaseOrder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PurchaseOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PurchaseOrder_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "PurchaseOrder_providerOrderId_key" ON "PurchaseOrder"("providerOrderId");
CREATE UNIQUE INDEX IF NOT EXISTS "PurchaseOrder_idempotencyKey_key" ON "PurchaseOrder"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "PurchaseOrder_userId_createdAt_idx" ON "PurchaseOrder"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "PurchaseOrder_status_idx" ON "PurchaseOrder"("status");
CREATE INDEX IF NOT EXISTS "PurchaseOrder_providerSubscriptionId_idx" ON "PurchaseOrder"("providerSubscriptionId");

-- 7. Create PaymentTransaction
CREATE TABLE IF NOT EXISTS "PaymentTransaction" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "purchaseOrderId" TEXT,
  "subscriptionId" TEXT,
  "provider" TEXT NOT NULL DEFAULT 'razorpay',
  "providerPaymentId" TEXT NOT NULL,
  "providerOrderId" TEXT,
  "providerInvoiceId" TEXT,
  "amountPaise" INTEGER NOT NULL,
  "refundedPaise" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "method" TEXT,
  "status" "PaymentTransactionStatus" NOT NULL DEFAULT 'INITIATED',
  "failureReason" TEXT,
  "rawMetadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentTransaction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PaymentTransaction_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "PaymentTransaction_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentTransaction_providerPaymentId_key" ON "PaymentTransaction"("providerPaymentId");
CREATE INDEX IF NOT EXISTS "PaymentTransaction_userId_createdAt_idx" ON "PaymentTransaction"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "PaymentTransaction_purchaseOrderId_idx" ON "PaymentTransaction"("purchaseOrderId");
CREATE INDEX IF NOT EXISTS "PaymentTransaction_subscriptionId_idx" ON "PaymentTransaction"("subscriptionId");
CREATE INDEX IF NOT EXISTS "PaymentTransaction_status_idx" ON "PaymentTransaction"("status");

-- 8. Create RefundRecord
CREATE TABLE IF NOT EXISTS "RefundRecord" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "purchaseOrderId" TEXT,
  "paymentTransactionId" TEXT,
  "provider" TEXT NOT NULL DEFAULT 'razorpay',
  "providerRefundId" TEXT NOT NULL,
  "kind" "RefundKind" NOT NULL DEFAULT 'REFUND',
  "amountPaise" INTEGER NOT NULL,
  "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
  "reason" TEXT,
  "policyOutcome" TEXT,
  "initiatedBy" TEXT,
  "processedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RefundRecord_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RefundRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "RefundRecord_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "RefundRecord_paymentTransactionId_fkey" FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "RefundRecord_providerRefundId_key" ON "RefundRecord"("providerRefundId");
CREATE INDEX IF NOT EXISTS "RefundRecord_userId_createdAt_idx" ON "RefundRecord"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "RefundRecord_purchaseOrderId_idx" ON "RefundRecord"("purchaseOrderId");
CREATE INDEX IF NOT EXISTS "RefundRecord_status_idx" ON "RefundRecord"("status");

-- 9. Create EntitlementBucket
CREATE TABLE IF NOT EXISTS "EntitlementBucket" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "resourceType" "EntitlementResourceType" NOT NULL,
  "sourceType" "EntitlementSourceType" NOT NULL,
  "productId" TEXT NOT NULL,
  "catalogVersion" TEXT NOT NULL,
  "purchaseOrderId" TEXT,
  "subscriptionId" TEXT,
  "cycleKey" TEXT,
  "priorityGroup" INTEGER NOT NULL,
  "initialQuantity" INTEGER NOT NULL,
  "remainingQuantity" INTEGER NOT NULL,
  "reservedQuantity" INTEGER NOT NULL DEFAULT 0,
  "activatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "status" "EntitlementBucketStatus" NOT NULL DEFAULT 'ACTIVE',
  "grantKey" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EntitlementBucket_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EntitlementBucket_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EntitlementBucket_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "EntitlementBucket_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "EntitlementBucket_grantKey_key" ON "EntitlementBucket"("grantKey");
CREATE INDEX IF NOT EXISTS "EntitlementBucket_userId_resourceType_status_priorityGroup__idx"
  ON "EntitlementBucket"("userId", "resourceType", "status", "priorityGroup", "expiresAt");
CREATE INDEX IF NOT EXISTS "EntitlementBucket_purchaseOrderId_idx" ON "EntitlementBucket"("purchaseOrderId");
CREATE INDEX IF NOT EXISTS "EntitlementBucket_subscriptionId_cycleKey_idx" ON "EntitlementBucket"("subscriptionId", "cycleKey");

-- 10. Create QuotaReservation
CREATE TABLE IF NOT EXISTS "QuotaReservation" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "resourceType" "EntitlementResourceType" NOT NULL,
  "operationId" TEXT NOT NULL,
  "requestId" TEXT,
  "jobId" TEXT,
  "status" "QuotaReservationStatus" NOT NULL DEFAULT 'RESERVED',
  "totalReserved" INTEGER NOT NULL,
  "totalConsumed" INTEGER NOT NULL DEFAULT 0,
  "allocations" JSONB NOT NULL,
  "provider" TEXT,
  "model" TEXT,
  "estimatedCostUsd" DOUBLE PRECISION,
  "actualCostUsd" DOUBLE PRECISION,
  "failureReason" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "finalizedAt" TIMESTAMP(3),
  "releasedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "QuotaReservation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "QuotaReservation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "QuotaReservation_operationId_key" ON "QuotaReservation"("operationId");
CREATE INDEX IF NOT EXISTS "QuotaReservation_userId_resourceType_status_idx" ON "QuotaReservation"("userId", "resourceType", "status");
CREATE INDEX IF NOT EXISTS "QuotaReservation_status_expiresAt_idx" ON "QuotaReservation"("status", "expiresAt");
CREATE INDEX IF NOT EXISTS "QuotaReservation_jobId_idx" ON "QuotaReservation"("jobId");

-- 11. Create EntitlementLedger
CREATE TABLE IF NOT EXISTS "EntitlementLedger" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "resourceType" "EntitlementResourceType" NOT NULL,
  "eventType" "LedgerEventType" NOT NULL,
  "status" "LedgerEntryStatus" NOT NULL DEFAULT 'APPLIED',
  "quantityDelta" INTEGER NOT NULL,
  "bucketId" TEXT,
  "entitlementSource" "EntitlementSourceType",
  "productId" TEXT,
  "purchaseOrderId" TEXT,
  "subscriptionId" TEXT,
  "requestId" TEXT,
  "reservationId" TEXT,
  "jobId" TEXT,
  "provider" TEXT,
  "model" TEXT,
  "tokensInput" INTEGER,
  "tokensOutput" INTEGER,
  "estimatedCostUsd" DOUBLE PRECISION,
  "actualCostUsd" DOUBLE PRECISION,
  "reason" TEXT,
  "idempotencyKey" TEXT,
  "metadata" JSONB,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EntitlementLedger_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EntitlementLedger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "EntitlementLedger_idempotencyKey_key" ON "EntitlementLedger"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "EntitlementLedger_userId_createdAt_idx" ON "EntitlementLedger"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "EntitlementLedger_userId_resourceType_createdAt_idx" ON "EntitlementLedger"("userId", "resourceType", "createdAt");
CREATE INDEX IF NOT EXISTS "EntitlementLedger_bucketId_idx" ON "EntitlementLedger"("bucketId");
CREATE INDEX IF NOT EXISTS "EntitlementLedger_purchaseOrderId_idx" ON "EntitlementLedger"("purchaseOrderId");
CREATE INDEX IF NOT EXISTS "EntitlementLedger_reservationId_idx" ON "EntitlementLedger"("reservationId");

-- 12. Create ProviderCostEvent
CREATE TABLE IF NOT EXISTS "ProviderCostEvent" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "resourceType" "EntitlementResourceType",
  "entitlementSource" "EntitlementSourceType",
  "operation" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "model" TEXT,
  "providerRequestId" TEXT,
  "jobId" TEXT,
  "requestId" TEXT,
  "reservationId" TEXT,
  "tokensInput" INTEGER,
  "tokensOutput" INTEGER,
  "audioSeconds" INTEGER,
  "retryCount" INTEGER NOT NULL DEFAULT 0,
  "durationMs" INTEGER,
  "success" BOOLEAN NOT NULL,
  "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "actualCostUsd" DOUBLE PRECISION,
  "costSource" TEXT NOT NULL DEFAULT 'ESTIMATED',
  "errorCategory" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProviderCostEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProviderCostEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "ProviderCostEvent_userId_createdAt_idx" ON "ProviderCostEvent"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "ProviderCostEvent_provider_createdAt_idx" ON "ProviderCostEvent"("provider", "createdAt");
CREATE INDEX IF NOT EXISTS "ProviderCostEvent_success_createdAt_idx" ON "ProviderCostEvent"("success", "createdAt");

-- 13. Create BillingSystemControl
CREATE TABLE IF NOT EXISTS "BillingSystemControl" (
  "key" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "reason" TEXT,
  "metadata" JSONB,
  "updatedBy" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BillingSystemControl_pkey" PRIMARY KEY ("key")
);
