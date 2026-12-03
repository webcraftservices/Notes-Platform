"use client";

import { useCallback } from "react";

export interface UploadScope {
  subjectId?: string;
  chapterId?: string;
  topicId?: string;
}

export interface UploadProgressEvent {
  progress: number; // 0-100
  phase: "uploading" | "finalizing";
}

export interface UploadOptions {
  durationSeconds?: number;
}

class XhrUploadError extends Error {
  readonly isNetworkFailure: boolean;
  readonly httpStatus: number;

  constructor(message: string, options: { isNetworkFailure?: boolean; httpStatus?: number } = {}) {
    super(message);
    this.name = "XhrUploadError";
    this.isNetworkFailure = Boolean(options.isNetworkFailure);
    this.httpStatus = options.httpStatus ?? 0;
  }
}

function isCrossOriginUrl(targetUrl: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const parsed = new URL(targetUrl, window.location.origin);
    return parsed.origin !== window.location.origin;
  } catch {
    return false;
  }
}

function sendXhrPut(
  url: string,
  file: File | Blob,
  headers: Record<string, string> | undefined,
  onProgress?: (event: UploadProgressEvent) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    Object.entries(headers ?? {}).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onProgress?.({ progress: Math.round((e.loaded / e.total) * 100), phase: "uploading" });
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(
          new XhrUploadError(
            tryParseError(xhr.responseText) ?? `Upload failed (HTTP ${xhr.status}).`,
            { httpStatus: xhr.status }
          )
        );
      }
    };
    xhr.onerror = () =>
      reject(
        new XhrUploadError("Upload failed — check your connection or storage CORS settings.", {
          isNetworkFailure: true,
          httpStatus: xhr.status,
        })
      );
    xhr.send(file);
  });
}

/**
 * Shared upload pipeline (request signed target -> XHR PUT bytes with progress ->
 * optional same-origin relay fallback if cross-origin S3/R2 CORS fails ->
 * complete endpoint -> abort cleanup on failure so no zombie UPLOADING rows remain).
 */
export function useMaterialUpload() {
  const upload = useCallback(
    async (
      file: File | Blob,
      filename: string,
      mimeType: string,
      scope: UploadScope,
      onProgress?: (event: UploadProgressEvent) => void,
      options?: UploadOptions
    ): Promise<{ materialId: string }> => {
      const requestRes = await fetch("/api/materials/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename, mimeType, sizeBytes: file.size, ...scope }),
      });

      if (!requestRes.ok) {
        const body = await requestRes.json().catch(() => ({}));
        throw new Error(body?.error ?? "Couldn't start the upload.");
      }

      const {
        materialId,
        uploadUrl,
        fallbackUploadUrl,
        abortUrl,
        headers,
      } = (await requestRes.json()) as {
        materialId: string;
        uploadUrl: string;
        fallbackUploadUrl?: string;
        abortUrl?: string;
        headers?: Record<string, string>;
      };

      const abortOrphanedUpload = async () => {
        const endpoint = abortUrl || `/api/materials/${materialId}/abort`;
        await fetch(endpoint, { method: "POST" }).catch(() => undefined);
      };

      try {
        try {
          await sendXhrPut(uploadUrl, file, headers, onProgress);
        } catch (err) {
          const canRelay =
            err instanceof XhrUploadError &&
            err.isNetworkFailure &&
            Boolean(fallbackUploadUrl) &&
            isCrossOriginUrl(uploadUrl);
          if (!canRelay || !fallbackUploadUrl) {
            throw err;
          }
          // Browser-direct CORS preflight/network to S3/R2 failed; fall back to authenticated server relay.
          await sendXhrPut(fallbackUploadUrl, file, headers, onProgress);
        }

        onProgress?.({ progress: 100, phase: "finalizing" });

        const hasDuration =
          typeof options?.durationSeconds === "number" &&
          Number.isFinite(options.durationSeconds) &&
          options.durationSeconds >= 0;

        const completeRes = await fetch(`/api/materials/${materialId}/complete`, {
          method: "POST",
          ...(hasDuration
            ? {
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ durationSeconds: Math.round(options!.durationSeconds!) }),
              }
            : {}),
        });
        if (!completeRes.ok) {
          const detail = tryParseError(await completeRes.text().catch(() => ""));
          throw new Error(detail ?? "Upload finished but processing failed.");
        }

        return { materialId };
      } catch (err) {
        await abortOrphanedUpload();
        throw err;
      }
    },
    []
  );

  return { upload };
}

function tryParseError(text: string): string | null {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.error === "string" ? parsed.error : null;
  } catch {
    return null;
  }
}
