import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateBillingConfiguration } from "@/lib/config/production-validation";

describe("Billing Configuration Validation, Worker Kill-Switches & Route Read Guards", () => {
  const origEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...origEnv };
  });

  afterEach(() => {
    process.env = origEnv;
    vi.restoreAllMocks();
  });

  it("validates Razorpay key pairing, webhook requirement, placeholder rejection, and test/live isolation without exposing secrets", () => {
    // Missing pair -> fail closed
    const unpaired = validateBillingConfiguration({
      RAZORPAY_KEY_ID: "rzp_test_123456",
    });
    expect(unpaired.ok).toBe(false);
    expect(unpaired.errors.some((e) => e.includes("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET"))).toBe(true);

    // Placeholder secret -> rejected, never echoed
    const secretMarker = "rzp_secret_unique_never_echo";
    const badWh = validateBillingConfiguration(
      {
        RAZORPAY_KEY_ID: "rzp_test_123456",
        RAZORPAY_KEY_SECRET: secretMarker,
      },
      { strict: true, role: "web" }
    );
    expect(badWh.ok).toBe(false);
    expect(badWh.errors.some((e) => e.includes("RAZORPAY_WEBHOOK_SECRET"))).toBe(true);
    expect(badWh.errors.join(" ")).not.toContain(secretMarker);

    // Test mode guard forbids live keys
    const liveUnderTestMode = validateBillingConfiguration(
      {
        ZENOTE_BILLING_TEST_MODE: "true",
        RAZORPAY_KEY_ID: "rzp_live_prodkey",
        RAZORPAY_KEY_SECRET: "live_secret_value_abc",
        RAZORPAY_WEBHOOK_SECRET: "whsec_real_value",
      },
      { strict: true, role: "web" }
    );
    expect(liveUnderTestMode.ok).toBe(false);
    expect(liveUnderTestMode.errors.some((e) => e.includes("ZENOTE_BILLING_TEST_MODE=true"))).toBe(true);
    expect(liveUnderTestMode.errors.join(" ")).not.toContain("live_secret_value_abc");

    // Strict mode with rzp_test_ fails unless explicitly acknowledged
    const strictUnackedTest = validateBillingConfiguration(
      {
        RAZORPAY_KEY_ID: "rzp_test_staging123",
        RAZORPAY_KEY_SECRET: "test_secret_abc",
        RAZORPAY_WEBHOOK_SECRET: "whsec_test_abc",
      },
      { strict: true, role: "web" }
    );
    expect(strictUnackedTest.ok).toBe(false);

    // Strict mode with explicit ZENOTE_BILLING_TEST_MODE=true passes with clear TEST MODE warning
    const strictStagingTest = validateBillingConfiguration(
      {
        ZENOTE_BILLING_TEST_MODE: "true",
        RAZORPAY_KEY_ID: "rzp_test_staging123",
        RAZORPAY_KEY_SECRET: "test_secret_abc",
        RAZORPAY_WEBHOOK_SECRET: "whsec_test_abc",
        RAZORPAY_PLAN_ID_PLUS_MONTHLY: "plan_pm",
        RAZORPAY_PLAN_ID_PLUS_ANNUAL: "plan_pa",
        RAZORPAY_PLAN_ID_PRO_MONTHLY: "plan_rm",
        RAZORPAY_PLAN_ID_PRO_ANNUAL: "plan_ra",
      },
      { strict: true, role: "web" }
    );
    expect(strictStagingTest.ok).toBe(true);
    expect(strictStagingTest.warnings.some((w) => w.includes("TEST MODE"))).toBe(true);

    const refundOverride = validateBillingConfiguration(
      {
        ZENOTE_BILLING_TEST_MODE: "true",
        ZENOTE_BILLING_REFUNDS_ENABLED: "true",
        RAZORPAY_KEY_ID: "rzp_test_staging123",
        RAZORPAY_KEY_SECRET: "test_secret_abc",
        RAZORPAY_WEBHOOK_SECRET: "whsec_test_abc",
      },
      { strict: true, role: "web" }
    );
    expect(refundOverride.warnings.some((w) => w.includes("env override is ignored"))).toBe(true);
  });

  it("allows GET /api/chapters/[chapterId]/topics even if free-tier topic cap is exhausted", async () => {
    const mockTopics = [{ id: "topic-1", title: "Topic 1", chapterId: "chap-1", order: 0 }];
    vi.doMock("@/lib/access", () => ({
      getSessionUser: vi.fn().mockResolvedValue({ id: "user-1", email: "u@zenote.test" }),
      getAccessibleChapter: vi.fn().mockResolvedValue({
        id: "chap-1",
        subject: { id: "subj-1", groupId: null },
      }),
      assertActiveGroupMemberForCreation: vi.fn(),
      NotAuthorizedError: class extends Error {},
    }));
    vi.doMock("@/lib/db", () => ({
      db: {
        topic: {
          findMany: vi.fn().mockResolvedValue(mockTopics),
          count: vi.fn().mockResolvedValue(999), // Over free topic limit
        },
      },
    }));

    const { GET } = await import("@/app/api/chapters/[chapterId]/topics/route");
    const res = await GET(new Request("https://example.test/api/chapters/chap-1/topics"), {
      params: Promise.resolve({ chapterId: "chap-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.topics).toHaveLength(1);
  });

  it("enforces worker kill-switch EMERGENCY_DISABLE_AI before calling AI service", async () => {
    const aiSpy = vi.fn();
    const failJobSpy = vi.fn().mockResolvedValue(undefined);
    const releaseSpy = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/db", () => ({
      db: {
        processingJob: {
          findUnique: vi.fn().mockResolvedValue({
            id: "job-ai-1",
            userId: "user-1",
            materialId: "mat-1",
            type: "AI_NOTE_GENERATION",
            metadata: { reservationId: "res-ai-1" },
          }),
        },
        material: {
          findUnique: vi.fn().mockResolvedValue({
            id: "mat-1",
            topicId: "top-1",
            type: "TEXT",
            extractedText: "Sample lecture notes text.",
            workspaceId: "ws-1",
            groupId: null,
          }),
        },
        topic: {
          findUnique: vi.fn().mockResolvedValue({ id: "top-1" }),
        },
        billingSystemControl: {
          findUnique: vi.fn().mockResolvedValue(null),
        },
        providerCostEvent: {
          create: vi.fn().mockResolvedValue(undefined),
        },
      },
    }));
    vi.doMock("@/lib/processing-jobs", () => ({
      claimJob: vi.fn().mockResolvedValue(true),
      completeJobWithin: vi.fn().mockResolvedValue(true),
      failJob: failJobSpy,
      isJobActive: vi.fn().mockResolvedValue(true),
      registerJobContext: vi.fn(),
    }));
    vi.doMock("@/lib/schema-compat", () => ({
      getSchemaCapabilityCachedOrDefault: vi.fn().mockResolvedValue(true),
      hasNoteExternalRefColumn: vi.fn().mockResolvedValue(true),
      hasProcessingJobQueueColumns: vi.fn().mockResolvedValue(true),
      NOTE_BASE_SELECT: {},
      PROCESSING_JOB_BASE_SELECT: {},
    }));
    vi.doMock("@/lib/services/ai", () => ({
      getAIService: () => ({
        providerName: "gemini",
        modelName: "gemini-2.5-flash-lite",
        generateNotes: aiSpy,
      }),
    }));
    vi.doMock("@/lib/billing/entitlements", () => ({
      finalizeReservation: vi.fn(),
      releaseReservation: releaseSpy,
      reserveQuota: vi.fn(),
    }));

    process.env.EMERGENCY_DISABLE_AI = "true";
    const { runNoteGenerationJob } = await import("@/lib/note-generation");
    await runNoteGenerationJob("job-ai-1");

    expect(aiSpy).not.toHaveBeenCalled();
    expect(failJobSpy).toHaveBeenCalledWith(
      "job-ai-1",
      "AI_NOTE_GENERATION",
      expect.objectContaining({ code: "SERVICE_TEMPORARILY_RESTRICTED" }),
      expect.any(String)
    );
    expect(releaseSpy).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: "res-ai-1" })
    );
  }, 15_000);

  it("enforces worker kill-switch EMERGENCY_DISABLE_TRANSCRIPTION before calling speech service", async () => {
    const speechSpy = vi.fn();
    const failTxJobSpy = vi.fn().mockResolvedValue(undefined);
    const releaseTxSpy = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/db", () => ({
      db: {
        processingJob: {
          findUnique: vi.fn().mockResolvedValue({
            id: "job-tx-1",
            userId: "user-1",
            materialId: "mat-audio-1",
            type: "TRANSCRIPTION",
            metadata: { reservationId: "res-tx-1", reservedSeconds: 60 },
          }),
        },
        material: {
          findUnique: vi.fn().mockResolvedValue({
            id: "mat-audio-1",
            topicId: "top-1",
            type: "AUDIO",
            storageKey: "uploads/test.mp3",
            mimeType: "audio/mpeg",
            durationSeconds: 45,
          }),
        },
        billingSystemControl: {
          findUnique: vi.fn().mockResolvedValue(null),
        },
        providerCostEvent: {
          create: vi.fn().mockResolvedValue(undefined),
        },
        transcript: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      },
    }));
    const { LocalStorageService } = await import("@/lib/services/storage-local");
    vi.doMock("@/lib/services/storage", () => {
      const inst = Object.create(LocalStorageService.prototype);
      inst.readFile = vi.fn().mockResolvedValue(Buffer.from("fake-mp3-bytes"));
      return { getStorageService: () => inst };
    });
    vi.doMock("@/lib/processing-jobs", () => ({
      claimJob: vi.fn().mockResolvedValue(true),
      completeJobWithin: vi.fn().mockResolvedValue(true),
      failJob: failTxJobSpy,
      isJobActive: vi.fn().mockResolvedValue(true),
      registerJobContext: vi.fn(),
    }));
    vi.doMock("@/lib/schema-compat", () => ({
      hasProcessingJobQueueColumns: vi.fn().mockResolvedValue(true),
      PROCESSING_JOB_BASE_SELECT: {},
    }));
    vi.doMock("@/lib/services/speech", () => ({
      getSpeechService: () => ({ transcribe: speechSpy }),
    }));
    vi.doMock("@/lib/billing/entitlements", () => ({
      finalizeReservation: vi.fn(),
      releaseReservation: releaseTxSpy,
      reserveQuota: vi.fn(),
    }));

    process.env.EMERGENCY_DISABLE_TRANSCRIPTION = "true";
    const { runTranscriptionJob } = await import("@/lib/transcription");
    await runTranscriptionJob("job-tx-1");

    expect(speechSpy).not.toHaveBeenCalled();
    expect(failTxJobSpy).toHaveBeenCalledWith(
      "job-tx-1",
      "TRANSCRIPTION",
      expect.objectContaining({ code: "SERVICE_TEMPORARILY_RESTRICTED" }),
      expect.any(String)
    );
    expect(releaseTxSpy).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: "res-tx-1" })
    );
  }, 15_000);
});
