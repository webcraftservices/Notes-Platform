export type ErrorCategory =
  | "rate_limit"
  | "quota"
  | "timeout"
  | "provider_unavailable"
  | "network"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "validation"
  | "unknown";

export interface ClassifiedError {
  category: ErrorCategory;
  message: string;
  isRetryable: boolean;
  code?: string;
}

const TECHNICAL_LEAK_PATTERNS = [
  /prisma/i,
  /\bselect\b[\s\S]*?\bfrom\b/i,
  /\binsert\b[\s\S]*?\binto\b/i,
  /\bupdate\b[\s\S]*?\bset\b/i,
  /\bdelete\b[\s\S]*?\bfrom\b/i,
  /\bcolumn\b/i,
  /\btable\b/i,
  /\bforeign\s+key\b/i,
  /\brelation\b/i,
  /\bat\s+Object\./i,
  /\bat\s+async\b/i,
  /\bstack\b/i,
  /\bpassword\b/i,
  /\bsecret\b/i,
  /\bbearer\b/i,
  /\btoken\b/i,
  /\bapi[-_]?key\b/i,
  /\bpg_\b/i,
  /\b42703\b/i,
  /\bP2002\b/i,
  /\bP2025\b/i,
  /\bECONNREFUSED\b/i,
  /\bETIMEDOUT\b/i,
  /\b(watchChannelId|externalSubscriptionId|attempts|externalRef)\b/i,
  /\(rsc\)/i,
  /\bnode_modules\b/i,
  /\bCannot find module\b/i,
  /\bfile:\/\/\//i,
  /[A-Za-z]:\\[^\s"'`]+/,
  /\/(?:usr|var|home|app|Users|tmp|opt|srv|root|mnt|workspaces)\/[^\s"'`]+/,
];

export function sanitizeErrorMessage(
  rawMessage?: unknown,
  fallback = "An unexpected error occurred. Please try again."
): string {
  if (typeof rawMessage !== "string" || !rawMessage.trim()) {
    return fallback;
  }
  const trimmed = rawMessage.trim();
  for (const pattern of TECHNICAL_LEAK_PATTERNS) {
    if (pattern.test(trimmed)) {
      return fallback;
    }
  }
  return trimmed;
}

export function classifyApiError(status: number, data?: unknown): ClassifiedError {
  const dataObj = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  const rawError = typeof dataObj.error === "string" ? dataObj.error : null;
  const rawCode = typeof dataObj.code === "string" ? dataObj.code : undefined;

  if (status === 429) {
    if (rawCode === "AI_QUOTA_EXCEEDED" || (rawError && /quota|credit/i.test(rawError))) {
      return {
        category: "quota",
        message:
          "You've used all of your AI credit quota for this billing period. Please upgrade your plan or wait for it to reset.",
        isRetryable: false,
        code: rawCode ?? "AI_QUOTA_EXCEEDED",
      };
    }
    return {
      category: "rate_limit",
      message: "You're sending requests too quickly. Please wait a moment and try again.",
      isRetryable: true,
      code: rawCode ?? "AI_RATE_LIMITED",
    };
  }

  if (status === 408 || status === 504) {
    return {
      category: "timeout",
      message: "The request timed out. Please check your connection and try again.",
      isRetryable: true,
      code: rawCode ?? "REQUEST_TIMEOUT",
    };
  }

  if (status === 503) {
    return {
      category: "provider_unavailable",
      message: "AI provider or service is temporarily unavailable. Please try again shortly.",
      isRetryable: true,
      code: rawCode ?? "SERVICE_UNAVAILABLE",
    };
  }

  if (status === 401) {
    return {
      category: "unauthorized",
      message: sanitizeErrorMessage(rawError, "You need to be signed in to perform this action."),
      isRetryable: false,
      code: rawCode ?? "UNAUTHORIZED",
    };
  }

  if (status === 403) {
    return {
      category: "forbidden",
      message: sanitizeErrorMessage(rawError, "You don't have permission to perform this action."),
      isRetryable: false,
      code: rawCode ?? "FORBIDDEN",
    };
  }

  if (status === 404) {
    return {
      category: "not_found",
      message: sanitizeErrorMessage(rawError, "The requested resource was not found."),
      isRetryable: false,
      code: rawCode ?? "NOT_FOUND",
    };
  }

  if (status === 409) {
    return {
      category: "validation",
      message: sanitizeErrorMessage(rawError, "A conflict occurred with the current state."),
      isRetryable: false,
      code: rawCode ?? "CONFLICT",
    };
  }

  if (status === 400) {
    return {
      category: "validation",
      message: sanitizeErrorMessage(rawError, "Invalid request. Please check your input and try again."),
      isRetryable: false,
      code: rawCode ?? "BAD_REQUEST",
    };
  }

  return {
    category: "unknown",
    message: sanitizeErrorMessage(rawError, "An unexpected server error occurred. Please try again."),
    isRetryable: true,
    code: rawCode ?? "INTERNAL_ERROR",
  };
}

export function classifyFetchError(error: unknown): ClassifiedError {
  if (error instanceof Error) {
    if (error.name === "AbortError" || /abort/i.test(error.message)) {
      return {
        category: "timeout",
        message: "The request was aborted or timed out. Please try again.",
        isRetryable: true,
        code: "ABORT_ERROR",
      };
    }
    if (/network|failed to fetch|econnrefused|offline/i.test(error.message)) {
      return {
        category: "network",
        message: "Network connection error. Please check your internet connection and try again.",
        isRetryable: true,
        code: "NETWORK_ERROR",
      };
    }
  }
  return {
    category: "network",
    message: "Unable to connect to the server. Please check your network connection and try again.",
    isRetryable: true,
    code: "FETCH_ERROR",
  };
}
