import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StorageService } from "./storage";
import { sanitizeKey } from "./storage-local";

/**
 * Phase 9.4 — explicit per-call budgets. The AWS SDK v3 sets no request
 * timeout of its own (only its built-in retry policy), so a stalled S3
 * endpoint would otherwise hold the caller open indefinitely.
 */
const S3_METADATA_TIMEOUT_MS = 15_000; // head/delete — tiny requests
const S3_TRANSFER_TIMEOUT_MS = 10 * 60 * 1000; // whole-object get/put

/**
 * Composes multiple AbortSignals safely into a single signal.
 * - Uses native AbortSignal.any() when available (Node 20+).
 * - Implements a leak-free fallback with one-shot listeners for Node 18 environments.
 * - Preserves the original abort reason.
 * - Handles already-aborted signals synchronously before listener registration.
 */
export function combineAbortSignals(signals: (AbortSignal | undefined | null)[]): AbortSignal {
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s));
  if (activeSignals.length === 0) {
    return new AbortController().signal;
  }
  if (activeSignals.length === 1) {
    return activeSignals[0]!;
  }

  for (const sig of activeSignals) {
    if (sig.aborted) {
      if (typeof AbortSignal.abort === "function") {
        return AbortSignal.abort(sig.reason);
      }
      const c = new AbortController();
      c.abort(sig.reason);
      return c.signal;
    }
  }

  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(activeSignals);
  }

  const controller = new AbortController();
  const cleanupFns: (() => void)[] = [];

  const onAbort = (sig: AbortSignal) => {
    controller.abort(sig.reason);
    for (const cleanup of cleanupFns) cleanup();
    cleanupFns.length = 0;
  };

  for (const sig of activeSignals) {
    const handler = () => onAbort(sig);
    sig.addEventListener("abort", handler, { once: true });
    cleanupFns.push(() => sig.removeEventListener("abort", handler));
  }

  return controller.signal;
}

/** True for the "object does not exist" outcome of a HEAD/GET, across AWS S3 and S3-compatible providers. */
export function isS3NotFoundError(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

/**
 * Production storage backend. Works against AWS S3 or any S3-compatible
 * endpoint (Cloudflare R2, Backblaze B2, MinIO, ...) via STORAGE_ENDPOINT.
 * Issues real, time-limited pre-signed URLs — uploads and downloads go
 * directly between the browser and object storage, never through this
 * app's server, which is what makes this the right backend for anything
 * beyond local development.
 */
export class S3StorageService implements StorageService {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: {
    endpoint?: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  }) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      // Path-style addressing is required by most non-AWS S3-compatible
      // providers (R2, MinIO); AWS itself accepts it too.
      forcePathStyle: !!config.endpoint,
      // AWS SDK v3 >= 3.729 injects x-amz-checksum-crc32 / x-amz-sdk-checksum-algorithm
      // headers/query params by default on PutObject, breaking browser CORS & R2 preflight PUTs
      // when using plain presigned URLs. Keep checksums opt-in ("WHEN_REQUIRED").
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async createUploadUrl(input: {
    key: string;
    contentType: string;
    maxSizeBytes: number;
  }): Promise<{ uploadUrl: string; key: string }> {
    const safeKey = sanitizeKey(input.key);
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: safeKey,
      ContentType: input.contentType,
      ContentLength: undefined,
    });
    const uploadUrl = await getSignedUrl(this.client, command, { expiresIn: 60 * 10 });
    return { uploadUrl, key: safeKey };
  }

  async createReadUrl(key: string, expiresInSeconds = 60 * 15): Promise<string> {
    const safeKey = sanitizeKey(key);
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: safeKey });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async deleteObject(key: string): Promise<void> {
    const safeKey = sanitizeKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: safeKey }), {
      abortSignal: AbortSignal.timeout(S3_METADATA_TIMEOUT_MS),
    });
  }

  async headObject(key: string): Promise<{ sizeBytes: number } | null> {
    const safeKey = sanitizeKey(key);
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: safeKey }), {
        abortSignal: AbortSignal.timeout(S3_METADATA_TIMEOUT_MS),
      });
      return { sizeBytes: res.ContentLength ?? 0 };
    } catch (err) {
      if (isS3NotFoundError(err)) return null;
      throw err;
    }
  }

  async getObjectBuffer(key: string, signal?: AbortSignal): Promise<Buffer> {
    const safeKey = sanitizeKey(key);
    const timeoutSignal = AbortSignal.timeout(S3_TRANSFER_TIMEOUT_MS);
    const combinedSignal = signal ? combineAbortSignals([signal, timeoutSignal]) : timeoutSignal;

    combinedSignal.throwIfAborted();

    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: safeKey }), {
      abortSignal: combinedSignal,
    });
    const body = res.Body;
    if (!body) throw new Error(`Object ${safeKey} has no body`);
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        combinedSignal.throwIfAborted();
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } finally {
      if (combinedSignal.aborted && typeof (body as any).destroy === "function") {
        try {
          (body as any).destroy();
        } catch {
          // ignore stream close errors on aborted exit
        }
      }
    }
  }

  async getObjectRange(key: string, range?: { start: number; end: number }): Promise<Buffer> {
    const safeKey = sanitizeKey(key);
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: safeKey,
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
      }),
      { abortSignal: AbortSignal.timeout(S3_TRANSFER_TIMEOUT_MS) }
    );
    const body = res.Body;
    if (!body) throw new Error(`Object ${safeKey} has no body`);
    const chunks: Uint8Array[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async putObjectBuffer(key: string, data: Buffer, contentType: string): Promise<void> {
    const safeKey = sanitizeKey(key);
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: safeKey, Body: data, ContentType: contentType }),
      { abortSignal: AbortSignal.timeout(S3_TRANSFER_TIMEOUT_MS) }
    );
  }
}
