# Zenote Billing — Razorpay Test-Mode Readiness, Rollback & Sandbox Acceptance Guide

> Status: **TEST MODE EXTERNAL SUB-GATE PASSED (`2026-12-03` on Isolated PG 18.6 + Cloudflare Tunnel); LIVE MODE (`rzp_live_*`), STAGING CUTOVER, GST INVOICING & REMAINING PLAN BROWSER FLOWS OPEN**
> Catalog Version: `2026-12-01.v1` (Currency: `INR`)

---

## 1. Environment Configuration for Razorpay Test Mode

Set the following variables exclusively in an **isolated staging environment** (never reuse live merchant credentials or run billing tests against shared Neon/production databases):

```bash
# Enforce Razorpay Test Mode guard (rejects rzp_live_ key IDs in validateBillingConfiguration)
ZENOTE_BILLING_TEST_MODE="true"
# Required if running with CLOUD_PRODUCTION_STRICT="true" in Azure Container Apps staging:
RAZORPAY_ALLOW_TEST_MODE_IN_STRICT="true"
# Note: Application-initiated refunds are source-locked disabled (BILLING_REFUNDS_ENABLED_BY_POLICY=false);
# environment overrides cannot enable refunds under current business policy.

# Obtain from Razorpay Dashboard -> Switch to "Test Mode" -> Settings -> API Keys
RAZORPAY_KEY_ID="rzp_test_..."
RAZORPAY_KEY_SECRET="<test_key_secret>"
RAZORPAY_WEBHOOK_SECRET="<test_webhook_secret>"

# Create 4 recurring Plans (INR) in Razorpay Test Mode matching approved catalog prices:
# - Plus Monthly: ₹149/month (14900 paise, monthly)
# - Plus Annual:  ₹1,199/year (119900 paise, yearly)
# - Pro Monthly:  ₹299/month (29900 paise, monthly)
# - Pro Annual:   ₹2,499/year (249900 paise, yearly)
RAZORPAY_PLAN_ID_PLUS_MONTHLY="plan_..."
RAZORPAY_PLAN_ID_PLUS_ANNUAL="plan_..."
RAZORPAY_PLAN_ID_PRO_MONTHLY="plan_..."
RAZORPAY_PLAN_ID_PRO_ANNUAL="plan_..."

# Optional anomaly protection & kill-switches (default safe active values)
ZENOTE_DAILY_USER_COST_CAP_USD="25"
EMERGENCY_DISABLE_BILLING_CHECKOUT="false"
EMERGENCY_DISABLE_AI="false"
EMERGENCY_DISABLE_TRANSCRIPTION="false"
EMERGENCY_DISABLE_UPLOADS="false"
```

### Runtime Safety Checks
- `validateBillingConfiguration()` (`src/lib/config/production-validation.ts`) rejects:
  - Unpaired `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`
  - Placeholder credentials (`isPlaceholderCredential`)
  - Missing `RAZORPAY_WEBHOOK_SECRET` in strict web deployments
  - Any non-`rzp_test_` key when `ZENOTE_BILLING_TEST_MODE="true"`
  - Any `rzp_test_` key in strict production unless `ZENOTE_BILLING_TEST_MODE="true"` or `RAZORPAY_ALLOW_TEST_MODE_IN_STRICT="true"` is explicitly set
- Never log or expose `RAZORPAY_KEY_SECRET` or `RAZORPAY_WEBHOOK_SECRET` in API responses, error strings, DOM, or logs.

---

## 2. Database Migration & Rollback / Forward-Recovery Plan

### Applying Monetization Schema Migration
The monetization migration is **strictly additive**:
- `prisma/migrations/20261201180000_monetization_razorpay_entitlements/migration.sql`
- Adds new billing/entitlement enums (`BillingProductKind`, `PurchaseOrderStatus`, `PaymentTxStatus`, `RefundStatus`, `EntitlementResourceType`, `EntitlementBucketSource`, `EntitlementBucketStatus`, `QuotaReservationStatus`, `EntitlementLedgerEventType`), adds nullable columns to `Subscription`, creates `PurchaseOrder`, `PaymentTransaction`, `RefundRecord`, `EntitlementBucket`, `QuotaReservation`, `EntitlementLedger`, `BillingWebhookEvent` (extensible), `ProviderCostEvent`, `BillingSystemControl`, and seeds initial kill-switch rows with `ON CONFLICT ("key") DO NOTHING`.

Run against an authorized staging or isolated PostgreSQL database (never unapproved shared DBs):
```bash
node scripts/migration-preflight.mjs
npx prisma migrate deploy
```

### Rollback & Emergency Mitigation Strategy
1. **Immediate Feature Rollback (Zero Schema Destructive Risk):**
   - Set `EMERGENCY_DISABLE_BILLING_CHECKOUT="true"` (env or DB `BillingSystemControl`) to immediately fail-closed all new `/api/billing/checkout` and paid `/api/billing/subscription/change-plan` upgrades (`HTTP 503 SERVICE_TEMPORARILY_RESTRICTED`), while preserving `/api/billing/webhook`, `/api/billing/subscription/cancel`, `/api/billing/reconcile`, and existing user entitlements. Application-initiated refunds on `/api/admin/billing/refund` remain source-locked disabled by current billing policy (`BILLING_REFUNDS_ENABLED_BY_POLICY = false`).
   - Use `EMERGENCY_DISABLE_AI`, `EMERGENCY_DISABLE_TRANSCRIPTION`, and `EMERGENCY_DISABLE_UPLOADS` to halt high-cost provider calls (including already-queued BullMQ worker jobs).
2. **Code Rollback Compatibility:**
   - Because `20261201180000_monetization_razorpay_entitlements` is purely additive (`ALTER TABLE ... ADD COLUMN` nullable/defaulted + new tables), rolling back application containers to an earlier revision does not break Prisma queries using older `schema-compat` guards.
   - Do **not** run destructive `DROP TABLE` / `DROP COLUMN` statements in staging/production unless no billing records exist and an explicit backup snapshot has been verified.
3. **Partial Failure Forward Recovery:**
   - Dropped verify callback / webhook timeout: invoke `POST /api/billing/reconcile` (reconciles both one-time `providerOrderId` payments, `providerSubscriptionId` remote status, deferred `replacementCancelPending` subscription cancellations, and entitlement cycle alignment).
   - Stale queued/crashed AI or transcription jobs: `reclaimExpiredReservationsTx()` reclaims expired open holds after `ttlMs` so user quotas are never permanently locked.

---

## 3. Current No-Refund Policy & Isolated PostgreSQL Gate

### Current No-Refund Business Policy (Locked at Source)
- **Runtime Enforcement (`Authored`, Verified Unmocked & E2E):** Application-initiated refunds are disabled fail-closed at both `POST /api/admin/billing/refund` and `initiatePurchaseRefund()` (`HTTP 403 REFUNDS_DISABLED_BY_POLICY`) via the immutable source-level module `src/lib/billing/refund-policy.ts` (`BILLING_REFUNDS_ENABLED_BY_POLICY = false`, `areRefundsEnabledByPolicy()`), with zero mutable runtime policy objects exported. Setting an environment variable (such as `ZENOTE_BILLING_REFUNDS_ENABLED="true"`) **cannot** activate refunds; future activation requires an intentional, reviewed source change. Customer settings (`/settings`), pricing (`/pricing`), and admin billing (`/admin/billing`) expose zero refund initiation forms or buttons.
- **Preserved Architecture:** `RefundRecord`, `PurchaseOrder` refund/dispute transitions, `PaymentGateway.issueRefund`, `reverseEntitlementsForPurchaseTx()`, atomic `REFUND_PENDING` concurrency locking, and `refund.*` / `payment.dispute.*` webhook handlers remain intact for future policy activation and gateway-originated dispute handling.

### Isolated PostgreSQL, FFmpeg & Environment Verification Status (`LIM-26`)
- **Strict Isolation Safeguards (`Configured` in `src/lib/testing/isolated-db-guard.ts`):** `billing-postgres-integration.test.ts` fails closed unless `DATABASE_URL === ISOLATED_TEST_DATABASE_URL`, `NODE_ENV !== "production"`, and the URL targets a non-Neon, non-shared (`neondb`/`postgres`/`zenote`) isolated database verified at runtime via `verifyLiveIsolatedDatabaseIdentity()`, plus PostgreSQL >= 17 (`server_version_num >= 170000`) and active `vector` (`pgvector`) extension assertions.
- **Sub-Gate A — Isolated PostgreSQL Integration (`Completed — Live Database Verified` on Isolated PostgreSQL 18.6 + `pgvector 0.8.1`):**
  - Executed `15/15` Prisma migrations (`20261201180000_monetization_razorpay_entitlements` included) against an isolated disposable PostgreSQL `18.6` + `pgvector 0.8.1` cluster (`127.0.0.1:5439/zenote_billing_test`; shared Neon `neondb` untouched).
  - Live concurrency testing uncovered and fixed a concurrency status bug in `verifyAndFulfillPurchase()` (`src/lib/billing/service.ts`): concurrent callers waiting on `pg_advisory_xact_lock` now propagate `txOutcome.alreadyGranted` out of `db.$transaction`, returning `already_granted` without repeating `cancelSupersededSubscriptionIfNeeded()`.
  - All `5` live PostgreSQL integration suites passed post-fix (**`37/37` tests**): `billing-postgres-integration.test.ts` (`2/2`), `lim09-concurrent-indexes.test.ts` (`12/12`), `search-postgres-integration.test.ts` (`10/10`), `study-postgres-integration.test.ts` (`5/5`), and `group-deletion-postgres-integration.test.ts` (`8/8`), with `0` leftover rows and `0` invalid indexes confirmed post-run.
- **Sub-Gate B — FFmpeg & Media Processing Verification (Environment-Separated):**
  - **Supported Linux Runtime (`Passed` in WSL2 Ubuntu `26.04.1`, Node `v22.22.2` + BtbN LGPL Linux FFmpeg):** Version & `-L` license inspection passed (`{ available: true, licenseType: "lgpl" }`), `media-ffmpeg-diagnostics.test.ts` passed **`7/7`**, and `ocr-and-media-integration.test.ts` passed **`8/8`** (`15/15` total on Linux).
  - **Windows Host Restriction (`Blocked` by OS Security Policy, Not Application Defect):** Windows Smart App Control (`VerifiedAndReputablePolicyState = 1`) blocks launching the unsigned `ffmpeg.exe` binary (`138,778,112` bytes), leaving `ocr-and-media-integration.test.ts` at **`7 passed | 1 failed (8)`** (`expect(lic.available).toBe(true)`). `classifyFfmpegExecFailure()` classifies generic `UNKNOWN` (`errno: -4094`) honestly as `exec_failed` rather than misreporting Smart App Control, reserves `launch_blocked` for `EACCES`/`EPERM`/policy blocks, and tests remain unweakened.
- **Full Regression Summary by Execution Environment (Post-Final-Code-Edit):**
  - **Static & Build Gates:** `typecheck` (0 errors), `lint` (0 errors/warnings), `prisma validate`, `build:worker` (`dist/workers/index.cjs`, `618 KB`), `next build` (`BypassSandbox: true`, `54/54` pages, `.env` scrubbed), and `verify-deployment-readiness.mjs` (`21/21`) all passed.
  - **Windows Vitest Full Suite:** `239 passed | 1 failed | 5 skipped (245)` files, `2,706 passed | 1 failed | 42 skipped (2,749)` tests (`1` failed: Windows Smart App Control FFmpeg block; `5` skipped files require live PG/Redis env).
  - **Mocked Browser UI E2E (`e2e/billing-monetization.spec.ts`):** `10/10` passed across Chromium, Firefox, WebKit, Mobile Chrome, and Mobile Safari (mocked catalog/routes only — not real Razorpay payment checkout).
  - **GitHub Actions `stage-a-verification.yml`:** Tracked separately as **Pending Reviewed Commit/Push** (`gh` CLI absent and uncommitted edits must not be pushed).
  - **Live Razorpay Test Mode & Staging:** **0 executed (`Externally Blocked` — see Section 5).**
- **Operator Command for Authorized Disposable Docker Host (`docker-compose.yml`):**
  ```bash
  docker compose up -d --build postgres migrate
  ISOLATED_TEST_DATABASE_URL="postgresql://zenote:zenote_local_pw@127.0.0.1:5433/zenote_local?schema=public" \
  DATABASE_URL="postgresql://zenote:zenote_local_pw@127.0.0.1:5433/zenote_local?schema=public" \
  npx vitest run --no-file-parallelism src/lib/billing/__tests__/billing-postgres-integration.test.ts
  ```
  > **Security Notice — Disposable Local-Only Test Credentials:** The username/password/URL shown above (`zenote` / `zenote_local_pw` on `127.0.0.1:5433/zenote_local`) match `docker-compose.yml` and `.github/workflows/stage-a-verification.yml` strictly for ephemeral, non-persistent local/CI containers. **Never** reuse `zenote_local_pw` or local Compose secrets in staging, Neon, Azure Key Vault, or production environments.

---

## 4. Razorpay Test-Mode Sandbox Acceptance Plan (Staging Execute-After-Provisioning)

Execute Scenarios #1 and #3–#12 against authorized staging once an isolated staging database is migrated (`20261201180000_monetization_razorpay_entitlements`), `RAZORPAY_KEY_ID=rzp_test_*` credentials & plan IDs are provisioned, and a public HTTPS webhook endpoint is active:

| # | Scenario | Method / Flow | Expected Verification Result | Current Gate Status |
|---|---|---|---|---|
| 1 | Config & Health Gate | `npm run verify:readiness` + `GET /api/health` | `validateBillingConfiguration` passes with explicit `TEST MODE` warning; Pricing & Settings show `Razorpay Test Mode` badge; zero secrets exposed | **Externally Blocked** (no `rzp_test_*` keys/staging host; offline readiness `21/21` passed) |
| 2 | Isolated PG Concurrency Suite | `ISOLATED_TEST_DATABASE_URL=... DATABASE_URL=... npx vitest run --no-file-parallelism src/lib/billing/__tests__/billing-postgres-integration.test.ts` | Advisory locks serialize concurrent reservations; unique constraints & ledger zero-drift balance pass on real PostgreSQL >= 17 + `pgvector` | **Executed & Passed** (`2/2` on isolated PostgreSQL `18.6` + `pgvector 0.8.1`; Stage A Docker CI awaiting commit/push) |
| 3 | One-Time Exam Pack Checkout & Verify | Select `Exam Sprint Pack` (₹79), pay with Razorpay Test Card/UPI | PO transitions `PAYMENT_INITIATED -> ENTITLEMENT_GRANTED`; 5 expiry-bound buckets created; transcription quota unchanged | **Externally Blocked** (no staging DB or `rzp_test_*` keys; hermetic + PG tests pass) |
| 4 | Transcription Pack FIFO Stack | Buy `Transcription Starter` (₹49) while Free cycle active | Non-expiring `TRANSCRIPTION_SECONDS` bucket created (`expiresAt: null`); plan cycle consumes first, pack consumes second | **Externally Blocked** (no `rzp_test_*` keys; hermetic + E2E catalog pass) |
| 5 | Subscription Checkout (Monthly & Annual) | Checkout `Plus Monthly` (₹149) and test `Pro Annual` (₹2,499) | `subscription.activated` grants monthly cycle (`cycleIndex=0`); annual grants 1 month at a time, not 12x | **Externally Blocked** (no `RAZORPAY_PLAN_ID_*`; annual slicing passed on isolated PG) |
| 6 | UPI Autopay Mandate Auth Charge | Test UPI Autopay ₹5 auth webhook (`subscription.authenticated` < plan price) | Tx logged as `AUTHORIZED`, PO stays `PAYMENT_PENDING`; Pro/Plus NOT unlocked until `subscription.activated` | **Externally Blocked** (no live Razorpay Test UPI callback; mocked unit test passes) |
| 7 | Duplicate Verify & Webhook Replay | Replay `POST /api/billing/verify` + duplicate `X-Razorpay-Event-Id` | Verify returns `already_granted`; webhook returns `duplicate_ignored`; no duplicate buckets/ledger entries | **Externally Blocked** (no live webhook endpoint; concurrent verify & replay passed on isolated PG) |
| 8 | Tampered Webhook & Amount Mismatch | Send invalid `X-Razorpay-Signature` or wrong amount webhook | Invalid sig rejected `400`; mismatched amount marks `RECONCILIATION_REQUIRED` and grants zero entitlements | **Externally Blocked** (no live webhook endpoint; signature/amount unit tests pass) |
| 9 | Mid-Cycle Upgrade & Replacement | Upgrade `Plus -> Pro` (UPI `update_not_supported` fallback) | New Pro checkout includes `replaceSubscriptionId`; old sub cancelled post-verify/webhook and retried via reconcile on transient error | **Externally Blocked** (no `rzp_test_*` keys; mocked concurrency & replacement tests pass) |
| 10 | Scheduled Downgrade & Cancel | Downgrade `Pro -> Plus` + `cancelAtPeriodEnd=true` | Access remains active through `currentPeriodEnd`; `ensureCurrentEntitlementCycleTx` downgrades after expiry without losing packs | **Externally Blocked** (no `rzp_test_*` keys; mocked unit tests pass) |
| 11 | No-Refund Policy & Dispute Webhooks | Attempt `POST /api/admin/billing/refund` (`BILLING_ADMIN`, including with `ZENOTE_BILLING_REFUNDS_ENABLED=true` override); replay `payment.dispute.created/lost/won` | Admin & service refund initiation rejected `403 REFUNDS_DISABLED_BY_POLICY` (immune to env overrides); dispute webhooks freeze/revoke/restore unreserved buckets without ledger drift | **Externally Blocked** for live Razorpay dispute delivery; **Unmocked policy + PG refund rejection passed** |
| 12 | Worker Kill-Switch & Top-Up | Toggle `EMERGENCY_DISABLE_AI` / `EMERGENCY_DISABLE_TRANSCRIPTION`; upload unknown-duration audio >25MB | Queued jobs fail safely (`503 SERVICE_TEMPORARILY_RESTRICTED`) releasing reservation; >25MB audio reserves duration delta before STT | **Externally Blocked** on live staging worker; hermetic kill-switch tests pass |

---

## 5. External Execution Prerequisite Checklist

Complete the following external infrastructure, credential, and authorization items before running staging migrations (`LIM-27`) and executing Razorpay Test Mode Scenarios #1 and #3–#12:

| What Is Missing | Why It Is Needed | Where It Must Be Configured | What Must Be Verified Before Use | Dependent Scenarios |
|---|---|---|---|---|
| **Authorized Staging `DATABASE_URL`** | Isolated runtime PostgreSQL + `pgvector` connection for `zenote-web` and `zenote-worker` (never use shared Neon `neondb`) | Azure Key Vault / ACA staging secret (`infra/azure/main.bicep`) or isolated staging `.env` | Live `SELECT current_database()`, PostgreSQL `>= 17`, `pgvector` active, confirms non-production/non-shared staging host | Scenarios #1, #3–#12 (`LIM-27`) |
| **Authorized Staging `DIRECT_URL`** | Direct non-pooled PostgreSQL URL required for Prisma advisory locks and `prisma migrate deploy` | Staging deployment CI/CD runner env (`scripts/prisma-direct.mjs`) | `node scripts/migration-preflight.mjs` confirms `DIRECT_URL` matches `DATABASE_URL` DB identity and targets non-pooler host | Scenarios #1, #3–#12 (`LIM-27`) |
| **`RAZORPAY_KEY_ID` (`rzp_test_*`)** | Authenticates Razorpay Orders/Subscriptions API calls and configures `checkout.js` modal in Test Mode | Azure Key Vault / ACA staging secrets (`zenote-web`) | Value begins strictly with `rzp_test_` (never `rzp_live_`); `ZENOTE_BILLING_TEST_MODE="true"` passes `validateBillingConfiguration()` | Scenarios #1, #3–#11 |
| **`RAZORPAY_KEY_SECRET`** | Server-side Basic Auth credential and HMAC-SHA256 verification key for Order/Subscription signatures | Azure Key Vault / ACA staging secrets (`zenote-web` only; never exposed to client) | Paired cleanly with `RAZORPAY_KEY_ID`; passes `validateBillingConfiguration()` without placeholder warnings | Scenarios #1, #3–#11 |
| **`RAZORPAY_WEBHOOK_SECRET`** | Constant-time HMAC-SHA256 verification of incoming `X-Razorpay-Signature` webhook payloads | Azure Key Vault / ACA staging secrets (`zenote-web`) AND Razorpay Dashboard Test Mode Webhooks | Matches Razorpay Test Mode Webhook secret; invalid signature rejected `400` before touching DB | Scenarios #1, #6–#11 |
| **4 Plan IDs (`RAZORPAY_PLAN_ID_PLUS_MONTHLY`, `..._PLUS_ANNUAL`, `..._PRO_MONTHLY`, `..._PRO_ANNUAL`)** | Required by `RazorpayPaymentGateway.resolveSubscriptionPlanId()` to create Plus/Pro monthly & annual subscriptions | Staging env / ACA config (`infra/azure/main.bicep` + staging Key Vault) | All 4 Test Mode plans exist in Razorpay INR catalog matching `₹149`, `₹1,199`, `₹299`, `₹2,499` | Scenarios #1, #5, #6, #9, #10 |
| **Public HTTPS Webhook Ingress** | Allows Razorpay servers to deliver live `payment.captured`, `subscription.*`, and `payment.dispute.*` callbacks | Staging ACA Ingress + `NEXTAUTH_URL` / `NEXT_PUBLIC_SITE_URL` (`https://<staging-host>/api/billing/webhook`) | Reachable over TLS (`200` on signed test delivery, `400` on invalid sig), points only to staging | Scenarios #6–#11 |
| **Staging Deployment & CLI Access** | Ability to build/push staging containers, hydrate Key Vault secrets, and run `prisma migrate deploy` (`az` / `gh` absent locally) | GitHub Actions OIDC (`cd-azure-container-apps.yml`) or authorized maintainer Azure session | Target ACA staging revision healthy (`/api/health` -> `200`), dedicated worker active (`workerActive: true`) | Scenarios #1, #3–#12 (`LIM-27`) |
| **Explicit Operator Authorization** | Approval to run additive DDL (`20261201180000_monetization_razorpay_entitlements`) and Test Mode merchant flows against named staging | Maintainer / staging owner sign-off prior to cutover | Staging DB identity & backup/PITR snapshot verified; no customer data impacted | Scenarios #1, #3–#12 (`LIM-27`) |
