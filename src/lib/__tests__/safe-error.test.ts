import { describe, expect, it } from "vitest";
import {
  classifyApiError,
  classifyFetchError,
  sanitizeErrorMessage,
} from "@/lib/safe-error";

describe("Safe Error Classification & Copy Sanitization (Feature 21)", () => {
  describe("sanitizeErrorMessage", () => {
    it("returns safe message when input is empty or null", () => {
      expect(sanitizeErrorMessage(null)).toBe("An unexpected error occurred. Please try again.");
      expect(sanitizeErrorMessage("")).toBe("An unexpected error occurred. Please try again.");
      expect(sanitizeErrorMessage(undefined)).toBe("An unexpected error occurred. Please try again.");
    });

    it("redacts SQL queries, column names, and table references", () => {
      const leaked = "Invalid `prisma.note.findUnique()` invocation: column Note.externalRef does not exist";
      expect(sanitizeErrorMessage(leaked)).toBe("An unexpected error occurred. Please try again.");

      const leakedSql = "SELECT * FROM notes WHERE secret_token = 'xyz'";
      expect(sanitizeErrorMessage(leakedSql)).toBe("An unexpected error occurred. Please try again.");
    });

    it("redacts multiline SQL queries across newlines", () => {
      expect(
        sanitizeErrorMessage("SELECT id, attempts\nFROM processing_jobs\nWHERE status = 'FAILED'")
      ).toBe("An unexpected error occurred. Please try again.");
      expect(sanitizeErrorMessage("UPDATE\nnotes\nSET title = 'x'")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("INSERT\nINTO\nusers (name)\nVALUES ('test')")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("DELETE\nFROM\nnotes\nWHERE id = '1'")).toBe(
        "An unexpected error occurred. Please try again."
      );
    });

    it("redacts database column names even when 'column' keyword is absent", () => {
      expect(sanitizeErrorMessage("Invalid value for watchChannelId: connection failed")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Stripe record externalSubscriptionId not found")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Field attempts exceeded threshold")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Note record externalRef is malformed")).toBe(
        "An unexpected error occurred. Please try again."
      );
    });

    it("redacts database error codes and stack trace paths", () => {
      expect(sanitizeErrorMessage("PostgreSQL 42703 undefined_column")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("PrismaClientKnownRequestError: P2002")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Error at Object.execute (/var/app/src/db.ts:42)")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(sanitizeErrorMessage("Server secret bearer_token_abc123 leaked")).toBe(
        "An unexpected error occurred. Please try again."
      );
      expect(
        sanitizeErrorMessage(
          "Couldn't read this PDF (Setting up fake worker failed: \"Cannot find module 'C:\\repo\\(rsc)\\node_modules\\pdfjs-dist\\legacy\\build\\pdf.worker.mjs'\")"
        )
      ).toBe("An unexpected error occurred. Please try again.");
      expect(
        sanitizeErrorMessage("ENOENT loading /app/node_modules/pdfjs-dist/legacy/build/pdf.mjs")
      ).toBe("An unexpected error occurred. Please try again.");
      expect(
        sanitizeErrorMessage("Import failed for file:///C:/Users/demo/worker.mjs")
      ).toBe("An unexpected error occurred. Please try again.");
    });

    it("preserves safe, user-friendly messages", () => {
      const safe = "Topic title must be 100 characters or fewer.";
      expect(sanitizeErrorMessage(safe)).toBe(safe);
    });
  });

  describe("classifyApiError", () => {
    it("differentiates quota exceeded from rate limiting on 429", () => {
      const quota = classifyApiError(429, {
        code: "AI_QUOTA_EXCEEDED",
        error: "Monthly quota reached",
      });
      expect(quota.category).toBe("quota");
      expect(quota.isRetryable).toBe(false);
      expect(quota.message).toContain("quota");

      const rateLimit = classifyApiError(429, {
        code: "AI_RATE_LIMITED",
        error: "Rate limit exceeded",
      });
      expect(rateLimit.category).toBe("rate_limit");
      expect(rateLimit.isRetryable).toBe(true);
      expect(rateLimit.message).toContain("quickly");
    });

    it("classifies timeouts on 408 and 504", () => {
      const timeout408 = classifyApiError(408);
      expect(timeout408.category).toBe("timeout");
      expect(timeout408.isRetryable).toBe(true);

      const timeout504 = classifyApiError(504);
      expect(timeout504.category).toBe("timeout");
      expect(timeout504.isRetryable).toBe(true);
    });

    it("classifies provider and service unavailability on 503", () => {
      const unavailable = classifyApiError(503, { error: "Gemini provider is down" });
      expect(unavailable.category).toBe("provider_unavailable");
      expect(unavailable.isRetryable).toBe(true);
      expect(unavailable.message).toContain("temporarily unavailable");
    });

    it("classifies authorization and permission errors on 401 and 403", () => {
      const unauthorized = classifyApiError(401);
      expect(unauthorized.category).toBe("unauthorized");
      expect(unauthorized.isRetryable).toBe(false);

      const forbidden = classifyApiError(403);
      expect(forbidden.category).toBe("forbidden");
      expect(forbidden.isRetryable).toBe(false);
    });

    it("classifies generic 500 server errors as unknown and retryable", () => {
      const serverErr = classifyApiError(500);
      expect(serverErr.category).toBe("unknown");
      expect(serverErr.isRetryable).toBe(true);
      expect(serverErr.message).toContain("unexpected");
    });
  });

  describe("classifyFetchError", () => {
    it("classifies AbortError as timeout", () => {
      const abort = new Error("The user aborted a request.");
      abort.name = "AbortError";
      const classified = classifyFetchError(abort);
      expect(classified.category).toBe("timeout");
      expect(classified.isRetryable).toBe(true);
    });

    it("classifies TypeError network failures as network category", () => {
      const netErr = new TypeError("Failed to fetch");
      const classified = classifyFetchError(netErr);
      expect(classified.category).toBe("network");
      expect(classified.isRetryable).toBe(true);
      expect(classified.message).toContain("internet connection");
    });
  });
});
