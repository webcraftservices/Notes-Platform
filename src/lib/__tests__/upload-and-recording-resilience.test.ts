import { beforeEach, describe, expect, it, vi } from "vitest";
import { S3StorageService } from "@/lib/services/storage-s3";
import { LocalStorageService } from "@/lib/services/storage-local";

const dbMocks = vi.hoisted(() => ({
  $transaction: vi.fn(),
  material: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    updateMany: vi.fn(),
  },
  subscription: { findUnique: vi.fn() },
  groupMember: { findFirst: vi.fn() },
  topic: { findFirst: vi.fn() },
  chapter: { findFirst: vi.fn() },
  subject: { findFirst: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: dbMocks }));

const accessMocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  getPrimaryWorkspace: vi.fn(),
  assertActiveGroupMemberForCreation: vi.fn(),
  NotAuthorizedError: class NotAuthorizedError extends Error {},
}));
vi.mock("@/lib/access", () => accessMocks);

const storageMocks = vi.hoisted(() => ({
  getStorageService: vi.fn(),
}));
vi.mock("@/lib/services/storage", () => storageMocks);

const cleanupMocks = vi.hoisted(() => ({
  deleteStorageObjectSafely: vi.fn().mockResolvedValue({ deleted: true }),
}));
vi.mock("@/lib/services/storage-cleanup", () => cleanupMocks);

const usageMocks = vi.hoisted(() => ({
  getStorageUsage: vi.fn(),
}));
vi.mock("@/lib/storage-usage", () => usageMocks);

const scopeMocks = vi.hoisted(() => ({
  resolveMaterialScope: vi.fn(),
  ScopeNotFoundError: class ScopeNotFoundError extends Error {},
}));
vi.mock("@/lib/materials-scope", () => scopeMocks);

vi.mock("@/lib/metadata-extraction", () => ({
  extractMetadata: vi.fn().mockResolvedValue({ durationSeconds: 42 }),
}));
vi.mock("@/lib/document-extraction", () => ({
  queueDocumentExtractionIfNeeded: vi.fn(),
}));
vi.mock("@/lib/activity", () => ({
  ActivityAction: { MATERIAL_ADDED: "material.added" },
  createActivityLog: vi.fn(),
}));
vi.mock("@/lib/observability/datadog", () => ({
  sendDatadogMetric: vi.fn(),
  sendDatadogLog: vi.fn(),
}));

import { POST as requestUploadUrl } from "@/app/api/materials/upload-url/route";
import { PUT as uploadRelayPut } from "@/app/api/materials/[materialId]/upload-relay/route";
import { POST as abortUploadPost } from "@/app/api/materials/[materialId]/abort/route";
import { POST as completeUploadPost } from "@/app/api/materials/[materialId]/complete/route";
import { extractMetadata } from "@/lib/metadata-extraction";
import { queueDocumentExtractionIfNeeded } from "@/lib/document-extraction";

describe("Material upload, S3 R2 presigned checksums, relay fallback, abort, and duration metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accessMocks.getSessionUser.mockResolvedValue({ id: "user-1", email: "user@test.com" });
    accessMocks.getPrimaryWorkspace.mockResolvedValue({ id: "ws-1" });
    usageMocks.getStorageUsage.mockResolvedValue({
      plan: { maxFileSizeBytes: 50 * 1024 * 1024 },
      remainingBytes: 500 * 1024 * 1024,
    });
    scopeMocks.resolveMaterialScope.mockResolvedValue({
      workspaceId: "ws-1",
      groupId: null,
      subjectId: null,
      chapterId: null,
      topicId: null,
    });
  });

  it("generates S3/R2 presigned PUT URLs without x-amz-checksum-crc32 or x-amz-sdk-checksum-algorithm query params", async () => {
    const s3 = new S3StorageService({
      endpoint: "https://account123.r2.cloudflarestorage.com",
      region: "auto",
      bucket: "notes-platform-prod",
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
    });

    const { uploadUrl } = await s3.createUploadUrl({
      key: "materials/user-1/rec-1.webm",
      contentType: "audio/webm",
      maxSizeBytes: 50 * 1024 * 1024,
    });

    const parsed = new URL(uploadUrl);
    expect(parsed.searchParams.has("x-amz-checksum-crc32")).toBe(false);
    expect(parsed.searchParams.has("x-amz-sdk-checksum-algorithm")).toBe(false);
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
  });

  it("marks newly created UPLOADING material FAILED+deleted if upload-url signing throws, and includes fallbackUploadUrl for S3", async () => {
    dbMocks.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        material: {
          create: vi.fn().mockResolvedValue({ id: "mat-signing-fail" }),
        },
      })
    );
    dbMocks.material.updateMany.mockResolvedValue({ count: 1 });
    storageMocks.getStorageService.mockReturnValue({
      createUploadUrl: vi.fn().mockRejectedValueOnce(new Error("S3 misconfigured")),
    });

    await expect(
      requestUploadUrl(
        new Request("https://example.test/api/materials/upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            filename: "recording.webm",
            mimeType: "audio/webm;codecs=opus",
            sizeBytes: 12345,
          }),
        })
      )
    ).rejects.toThrow("S3 misconfigured");

    expect(dbMocks.material.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "mat-signing-fail", status: "UPLOADING" },
        data: expect.objectContaining({ status: "FAILED", deletedAt: expect.any(Date) }),
      })
    );

    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.createUploadUrl = vi.fn().mockResolvedValue({
      uploadUrl: "https://r2.example/presigned-put",
      key: "materials/user-1/mat-ok.webm",
    });
    s3.putObjectBuffer = vi.fn();
    storageMocks.getStorageService.mockReturnValue(s3);

    const res = await requestUploadUrl(
      new Request("https://example.test/api/materials/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: "recording.webm",
          mimeType: "audio/webm;codecs=opus",
          sizeBytes: 12345,
        }),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.fallbackUploadUrl).toBe("/api/materials/mat-signing-fail/upload-relay");
    expect(json.abortUrl).toBe("/api/materials/mat-signing-fail/abort");
  });

  it("relays bytes to S3 via PUT /api/materials/[materialId]/upload-relay with strict auth, size & ownership checks", async () => {
    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.putObjectBuffer = vi.fn().mockResolvedValue(undefined);
    storageMocks.getStorageService.mockReturnValue(s3);

    dbMocks.material.findFirst.mockResolvedValue({
      id: "mat-relay-1",
      ownerId: "user-1",
      groupId: null,
      topicId: null,
      chapterId: null,
      subjectId: null,
      status: "UPLOADING",
      storageKey: "materials/user-1/mat-relay-1.webm",
      mimeType: "audio/webm",
      deletedAt: null,
    });

    // Valid WebM EBML magic header bytes so signature validation accepts the stream
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]);
    const res = await uploadRelayPut(
      new Request("https://example.test/api/materials/mat-relay-1/upload-relay", {
        method: "PUT",
        body: bytes,
      }),
      { params: Promise.resolve({ materialId: "mat-relay-1" }) }
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, sizeBytes: 6, relayed: true });
    expect(s3.putObjectBuffer).toHaveBeenCalledWith(
      "materials/user-1/mat-relay-1.webm",
      expect.any(Buffer),
      "audio/webm"
    );

    // Rejects spoofed binary payload disguised as WebM
    const spoofedRes = await uploadRelayPut(
      new Request("https://example.test/api/materials/mat-relay-1/upload-relay", {
        method: "PUT",
        body: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]),
      }),
      { params: Promise.resolve({ materialId: "mat-relay-1" }) }
    );
    expect(spoofedRes.status).toBe(415);

    // Rejects LocalStorageService
    storageMocks.getStorageService.mockReturnValue(Object.create(LocalStorageService.prototype));
    const localRes = await uploadRelayPut(
      new Request("https://example.test/api/materials/mat-relay-1/upload-relay", {
        method: "PUT",
        body: bytes,
      }),
      { params: Promise.resolve({ materialId: "mat-relay-1" }) }
    );
    expect(localRes.status).toBe(400);
  });

  it("aborts in-progress uploads via POST /api/materials/[materialId]/abort without affecting READY materials", async () => {
    dbMocks.material.findUnique.mockResolvedValueOnce({
      id: "mat-abort-1",
      ownerId: "user-1",
      status: "UPLOADING",
      storageKey: "materials/user-1/mat-abort-1.webm",
      deletedAt: null,
    });
    dbMocks.material.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await abortUploadPost(
      new Request("https://example.test/api/materials/mat-abort-1/abort", { method: "POST" }),
      { params: Promise.resolve({ materialId: "mat-abort-1" }) }
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ aborted: true });
    expect(cleanupMocks.deleteStorageObjectSafely).toHaveBeenCalledWith(
      "materials/user-1/mat-abort-1.webm",
      expect.objectContaining({ route: "materials/[materialId]/abort" })
    );

    dbMocks.material.findUnique.mockResolvedValueOnce({
      id: "mat-ready-1",
      ownerId: "user-1",
      status: "READY",
      storageKey: "materials/user-1/mat-ready-1.webm",
      deletedAt: null,
    });
    const readyRes = await abortUploadPost(
      new Request("https://example.test/api/materials/mat-ready-1/abort", { method: "POST" }),
      { params: Promise.resolve({ materialId: "mat-ready-1" }) }
    );
    expect(readyRes.status).toBe(409);
  });

  it("extracts or persists client-supplied durationSeconds when completing S3 audio uploads", async () => {
    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.headObject = vi.fn().mockResolvedValue({ sizeBytes: 4096 });
    s3.deleteObject = vi.fn();
    storageMocks.getStorageService.mockReturnValue(s3);

    dbMocks.material.findUnique.mockResolvedValue({
      id: "mat-rec-1",
      ownerId: "user-1",
      groupId: null,
      status: "UPLOADING",
      storageKey: "materials/user-1/mat-rec-1.webm",
      type: "AUDIO",
      deletedAt: null,
    });
    dbMocks.material.updateMany.mockResolvedValueOnce({ count: 1 });
    dbMocks.material.findUniqueOrThrow.mockResolvedValueOnce({
      id: "mat-rec-1",
      status: "READY",
      durationSeconds: 37,
    });
    dbMocks.$transaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        material: dbMocks.material,
        subscription: { findUnique: vi.fn().mockResolvedValue({ plan: "FREE", status: "ACTIVE" }) },
      })
    );
    (dbMocks.material as unknown as { aggregate?: unknown }).aggregate = vi
      .fn()
      .mockResolvedValue({ _sum: { sizeBytes: 0 } });

    const res = await completeUploadPost(
      new Request("https://example.test/api/materials/mat-rec-1/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ durationSeconds: 37 }),
      }),
      { params: Promise.resolve({ materialId: "mat-rec-1" }) }
    );
    expect(res.status).toBe(200);
    expect(dbMocks.material.updateMany).toHaveBeenCalledWith({
      where: { id: "mat-rec-1", status: "UPLOADING" },
      data: { status: "READY", sizeBytes: 4096, durationSeconds: 37 },
    });
  });

  it("skips redundant R2 download and synchronous extractMetadata on S3 PDF completion while enforcing quota, Server-Timing, and extraction queueing", async () => {
    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.headObject = vi.fn().mockResolvedValue({ sizeBytes: 566_000 });
    s3.getObjectBuffer = vi.fn().mockRejectedValue(new Error("Should NOT download PDF during /complete"));
    s3.deleteObject = vi.fn().mockResolvedValue(undefined);
    storageMocks.getStorageService.mockReturnValue(s3);

    dbMocks.material.findUnique.mockResolvedValueOnce({
      id: "mat-pdf-1",
      ownerId: "user-1",
      groupId: null,
      topicId: "topic-1",
      chapterId: "chap-1",
      subjectId: "subj-1",
      status: "UPLOADING",
      storageKey: "materials/user-1/mat-pdf-1.pdf",
      type: "PDF",
      deletedAt: null,
    });
    dbMocks.material.updateMany.mockResolvedValueOnce({ count: 1 });
    dbMocks.material.findUniqueOrThrow.mockResolvedValueOnce({
      id: "mat-pdf-1",
      status: "READY",
      sizeBytes: 566_000,
      type: "PDF",
      storageKey: "materials/user-1/mat-pdf-1.pdf",
      extractedText: null,
    });

    const txMock = {
      topic: { findFirst: vi.fn().mockResolvedValue({ id: "topic-1" }) },
      chapter: { findFirst: vi.fn().mockResolvedValue({ id: "chap-1" }) },
      subject: { findFirst: vi.fn().mockResolvedValue({ id: "subj-1" }) },
      material: {
        findUnique: vi.fn().mockResolvedValue({ deletedAt: null }),
        aggregate: vi.fn().mockResolvedValue({ _sum: { sizeBytes: 1024 } }),
        updateMany: dbMocks.material.updateMany,
        findUniqueOrThrow: dbMocks.material.findUniqueOrThrow,
      },
      subscription: { findUnique: vi.fn().mockResolvedValue({ plan: "FREE", status: "ACTIVE" }) },
    };
    dbMocks.$transaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock));

    const res = await completeUploadPost(
      new Request("https://example.test/api/materials/mat-pdf-1/complete", { method: "POST" }),
      { params: Promise.resolve({ materialId: "mat-pdf-1" }) }
    );

    expect(res.status).toBe(200);
    expect(s3.headObject).toHaveBeenCalledWith("materials/user-1/mat-pdf-1.pdf");
    expect(s3.getObjectBuffer).not.toHaveBeenCalled();
    expect(extractMetadata).not.toHaveBeenCalled();
    expect(res.headers.get("Server-Timing")).toContain("r2_head;dur=");
    expect(res.headers.get("Server-Timing")).toContain("total;dur=");
    expect(queueDocumentExtractionIfNeeded).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mat-pdf-1", status: "READY" }),
      "user-1"
    );
  });

  it("rejects S3 completion atomically with 413 and cleans up R2 object when in-tx storage quota is exceeded", async () => {
    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.headObject = vi.fn().mockResolvedValue({ sizeBytes: 566_000 });
    s3.getObjectBuffer = vi.fn();
    s3.deleteObject = vi.fn().mockResolvedValue(undefined);
    storageMocks.getStorageService.mockReturnValue(s3);

    dbMocks.material.findUnique.mockResolvedValueOnce({
      id: "mat-pdf-overquota",
      ownerId: "user-1",
      groupId: null,
      status: "UPLOADING",
      storageKey: "materials/user-1/mat-pdf-overquota.pdf",
      type: "PDF",
      deletedAt: null,
    });

    const txMock = {
      material: {
        findUnique: vi.fn().mockResolvedValue({ deletedAt: null }),
        // Existing usage right under 1GB FREE limit so adding 566KB inside tx overflows
        aggregate: vi.fn().mockResolvedValue({ _sum: { sizeBytes: 1024 * 1024 * 1024 - 100 } }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: vi.fn(),
      },
      subscription: { findUnique: vi.fn().mockResolvedValue({ plan: "FREE", status: "ACTIVE" }) },
    };
    dbMocks.$transaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock));

    const res = await completeUploadPost(
      new Request("https://example.test/api/materials/mat-pdf-overquota/complete", { method: "POST" }),
      { params: Promise.resolve({ materialId: "mat-pdf-overquota" }) }
    );

    expect(res.status).toBe(413);
    expect(s3.getObjectBuffer).not.toHaveBeenCalled();
    expect(cleanupMocks.deleteStorageObjectSafely).toHaveBeenCalledWith(
      "materials/user-1/mat-pdf-overquota.pdf",
      expect.objectContaining({ route: "materials/[materialId]/complete", materialId: "mat-pdf-overquota" })
    );
  });

  it("skips getPrimaryWorkspace query during upload-url initialization when explicit topicId scope is supplied", async () => {
    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.createUploadUrl = vi.fn().mockResolvedValue({
      uploadUrl: "https://r2.example/presigned-pdf",
      key: "materials/user-1/mat-topic.pdf",
    });
    s3.putObjectBuffer = vi.fn();
    storageMocks.getStorageService.mockReturnValue(s3);

    const validTopicCuid = "clxtopic1234567890abcdefg";
    scopeMocks.resolveMaterialScope.mockResolvedValueOnce({
      workspaceId: "ws-1",
      groupId: null,
      subjectId: "subj-1",
      chapterId: "chap-1",
      topicId: validTopicCuid,
    });

    dbMocks.$transaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        topic: { findFirst: vi.fn().mockResolvedValue({ id: validTopicCuid }) },
        chapter: { findFirst: vi.fn().mockResolvedValue({ id: "chap-1" }) },
        subject: { findFirst: vi.fn().mockResolvedValue({ id: "subj-1" }) },
        material: { create: vi.fn().mockResolvedValue({ id: "mat-topic" }) },
      })
    );

    const res = await requestUploadUrl(
      new Request("https://example.test/api/materials/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: "lecture.pdf",
          mimeType: "application/pdf",
          sizeBytes: 566_000,
          topicId: validTopicCuid,
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(accessMocks.getPrimaryWorkspace).not.toHaveBeenCalled();
    expect(res.headers.get("Server-Timing")).toContain("scope_resolve;dur=");
  });

  it("rejects upload-relay with 404 when topic scope became soft-deleted concurrently", async () => {
    const s3 = Object.create(S3StorageService.prototype) as S3StorageService;
    s3.putObjectBuffer = vi.fn();
    storageMocks.getStorageService.mockReturnValue(s3);

    dbMocks.material.findFirst.mockResolvedValueOnce({
      id: "mat-relay-deleted-topic",
      ownerId: "user-1",
      groupId: null,
      topicId: "topic-deleted",
      chapterId: null,
      subjectId: null,
      status: "UPLOADING",
      storageKey: "materials/user-1/mat-relay-deleted-topic.pdf",
      mimeType: "application/pdf",
      deletedAt: null,
    });
    dbMocks.topic.findFirst.mockResolvedValueOnce(null);

    const res = await uploadRelayPut(
      new Request("https://example.test/api/materials/mat-relay-deleted-topic/upload-relay", {
        method: "PUT",
        body: new Uint8Array([1, 2, 3]),
      }),
      { params: Promise.resolve({ materialId: "mat-relay-deleted-topic" }) }
    );

    expect(res.status).toBe(404);
    expect(s3.putObjectBuffer).not.toHaveBeenCalled();
  });
});
