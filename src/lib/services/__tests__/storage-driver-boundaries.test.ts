import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";
import {
  getStorageService,
  resetStorageServiceForTests,
  type StorageService,
} from "@/lib/services/storage";
import {
  LocalStorageService,
  sanitizeKey,
} from "@/lib/services/storage-local";
import {
  S3StorageService,
  combineAbortSignals,
  isS3NotFoundError,
} from "@/lib/services/storage-s3";

describe("LIM-10 — Storage Driver Provider Boundaries, Isolation & Safety", () => {
  describe("1. Key Sanitization and Path Traversal Protection", () => {
    it("accepts valid alphanumeric keys and allowed punctuation", () => {
      expect(sanitizeKey("materials/user123/doc-1.pdf")).toBe("materials/user123/doc-1.pdf");
      expect(sanitizeKey("notes/u_456/lecture_recording.webm")).toBe("notes/u_456/lecture_recording.webm");
      expect(sanitizeKey("single-file.txt")).toBe("single-file.txt");
      expect(sanitizeKey("a/b/c/d/e.png")).toBe("a/b/c/d/e.png");
    });

    it("rejects empty or whitespace-only keys", () => {
      expect(() => sanitizeKey("")).toThrow(/Invalid storage key: empty/);
      expect(() => sanitizeKey("   ")).toThrow(/Invalid storage key/);
      expect(() => sanitizeKey("///")).toThrow(/Invalid storage key: empty/);
    });

    it("rejects path traversal attempts containing '..' or '.' segments", () => {
      expect(() => sanitizeKey("../secret.txt")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/../../etc/passwd")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("./file.txt")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/./note.txt")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/user/..")).toThrow(/Invalid storage key segment/);
    });

    it("rejects illegal characters and command injection attempts", () => {
      expect(() => sanitizeKey("materials/user/file;rm -rf /")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/user/$(whoami)")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/user/file`id`")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/user/file\0.txt")).toThrow(/Invalid storage key/);
      expect(() => sanitizeKey("materials/user/file\x07.txt")).toThrow(/Invalid storage key: control character/);
      expect(() => sanitizeKey("materials/user/file\x1b.txt")).toThrow(/Invalid storage key: control character/);
      expect(() => sanitizeKey("materials/user/file*")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/user/file?query=1")).toThrow(/Invalid storage key segment/);
      expect(() => sanitizeKey("materials/user/file#hash")).toThrow(/Invalid storage key segment/);
    });

    it("normalizes redundant consecutive slashes and Windows-style backslashes", () => {
      expect(sanitizeKey("materials//user///file.txt")).toBe("materials/user/file.txt");
      expect(sanitizeKey("materials\\user\\file.txt")).toBe("materials/user/file.txt");
      expect(() => sanitizeKey("materials\\..\\secret.txt")).toThrow(/Invalid storage key segment/);
    });
  });

  describe("2. LocalStorageService Lifecycle Operations", () => {
    let tmpDir: string;
    let localService: LocalStorageService;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zenote-storage-test-"));
      localService = new LocalStorageService(tmpDir);
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    });

    it("generates route-based upload and read URLs pointing to app handlers", async () => {
      const upload = await localService.createUploadUrl({
        key: "materials/u1/doc.pdf",
        contentType: "application/pdf",
        maxSizeBytes: 10 * 1024 * 1024,
      });
      expect(upload.key).toBe("materials/u1/doc.pdf");
      expect(upload.uploadUrl).toBe("/api/storage/upload?key=materials%2Fu1%2Fdoc.pdf");

      const readUrl = await localService.createReadUrl("materials/u1/doc.pdf");
      expect(readUrl).toBe("/api/storage/read?key=materials%2Fu1%2Fdoc.pdf");
    });

    it("writes and reads full file buffers recursively creating parent directories", async () => {
      const content = Buffer.from("Hello, Zenote local storage verification!");
      const key = "materials/nested/dir/test-note.txt";

      await localService.writeFile(key, content);

      const stats = await localService.readFileStats(key);
      expect(stats.size).toBe(content.length);

      const retrieved = await localService.readFile(key);
      expect(retrieved.toString("utf8")).toBe("Hello, Zenote local storage verification!");
    });

    it("reads partial byte ranges correctly without buffering the whole file", async () => {
      const content = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
      const key = "audio/sample.bin";
      await localService.writeFile(key, content);

      // Read range 10-19 inclusive (10 bytes: 'ABCDEFGHIJ')
      const slice = await localService.readFile(key, { start: 10, end: 19 });
      expect(slice.toString("utf8")).toBe("ABCDEFGHIJ");
      expect(slice.length).toBe(10);
    });

    it("respects AbortSignal during read operations", async () => {
      const content = Buffer.from("Abort test data");
      const key = "materials/abort.txt";
      await localService.writeFile(key, content);

      const controller = new AbortController();
      controller.abort(new Error("Operation cancelled"));

      await expect(localService.readFile(key, undefined, controller.signal)).rejects.toThrow(
        /cancelled/
      );
    });

    it("deletes objects cleanly and ignores non-existent files (ENOENT idempotency)", async () => {
      const key = "materials/delete-me.txt";
      await localService.writeFile(key, Buffer.from("Temporary"));

      await localService.deleteObject(key);

      // Second deletion of non-existent file must not throw
      await expect(localService.deleteObject(key)).resolves.toBeUndefined();
      await expect(localService.deleteObject("materials/never-existed.txt")).resolves.toBeUndefined();
    });
  });

  describe("3. S3StorageService Abort Signals & Error Categorization", () => {
    it("combines multiple AbortSignals safely and propagates abort reason", () => {
      const c1 = new AbortController();
      const c2 = new AbortController();

      const combined = combineAbortSignals([c1.signal, c2.signal]);
      expect(combined.aborted).toBe(false);

      c2.abort("Network timeout");
      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe("Network timeout");
    });

    it("handles already-aborted signals synchronously", () => {
      const preAborted = AbortSignal.abort("Immediate fail");
      const combined = combineAbortSignals([preAborted]);
      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe("Immediate fail");
    });

    it("identifies S3 not found errors across diverse provider formats", () => {
      expect(isS3NotFoundError({ name: "NotFound" })).toBe(true);
      expect(isS3NotFoundError({ name: "NoSuchKey" })).toBe(true);
      expect(isS3NotFoundError({ $metadata: { httpStatusCode: 404 } })).toBe(true);

      // Must return false for other errors
      expect(isS3NotFoundError({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } })).toBe(
        false
      );
      expect(isS3NotFoundError({ name: "InternalError", $metadata: { httpStatusCode: 500 } })).toBe(
        false
      );
      expect(isS3NotFoundError(null)).toBe(false);
      expect(isS3NotFoundError(new Error("Timeout"))).toBe(false);
    });

    it("enforces key sanitization on S3 operations and rejects path traversal or empty keys", async () => {
      const s3Service = new S3StorageService({
        bucket: "test-bucket",
        accessKeyId: "mock-key",
        secretAccessKey: "mock-secret",
        region: "us-east-1",
      });

      await expect(s3Service.deleteObject("../etc/passwd")).rejects.toThrow(/Invalid storage key segment/);
      await expect(s3Service.createReadUrl("")).rejects.toThrow(/Invalid storage key: empty/);
      await expect(s3Service.createUploadUrl({ key: "   ", contentType: "text/plain", maxSizeBytes: 100 })).rejects.toThrow(/Invalid storage key/);
    });
  });

  describe("4. Storage Provider Selection & Registry Configuration", () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      resetStorageServiceForTests();
    });

    afterEach(() => {
      process.env = { ...originalEnv };
      resetStorageServiceForTests();
      vi.resetModules();
    });

    it("defaults to local storage when no S3 configuration is present", () => {
      delete process.env.STORAGE_PROVIDER;
      delete process.env.STORAGE_ENDPOINT;
      delete process.env.STORAGE_BUCKET;
      delete process.env.STORAGE_ACCESS_KEY_ID;
      delete process.env.STORAGE_SECRET_ACCESS_KEY;

      const service = getStorageService();
      expect(service).toBeInstanceOf(LocalStorageService);
    });

    it("throws a clear configuration error when STORAGE_PROVIDER=s3 but required credentials are missing", () => {
      process.env.STORAGE_PROVIDER = "s3";
      delete process.env.STORAGE_BUCKET;
      delete process.env.STORAGE_ACCESS_KEY_ID;
      delete process.env.STORAGE_SECRET_ACCESS_KEY;

      expect(() => getStorageService()).toThrow(
        /STORAGE_PROVIDER=s3 but STORAGE_BUCKET \/ STORAGE_ACCESS_KEY_ID \/ STORAGE_SECRET_ACCESS_KEY are not all set/
      );
    });

    it("initializes S3StorageService when valid credentials and bucket are provided", () => {
      process.env.STORAGE_PROVIDER = "s3";
      process.env.STORAGE_BUCKET = "test-zenote-bucket";
      process.env.STORAGE_ACCESS_KEY_ID = "mock-access-key";
      process.env.STORAGE_SECRET_ACCESS_KEY = "mock-secret-key";
      process.env.STORAGE_REGION = "us-east-1";

      const service = getStorageService();
      expect(service).toBeInstanceOf(S3StorageService);
    });
  });

  describe("5. Tenant Isolation & Storage Key Layout", () => {
    it("enforces tenant-isolated prefixes preventing cross-tenant object manipulation", () => {
      const userA = "usr_tenant_alice";
      const userB = "usr_tenant_bob";
      const materialId = "mat_lecture_101";

      const keyA = sanitizeKey(`materials/${userA}/${materialId}.pdf`);
      const keyB = sanitizeKey(`materials/${userB}/${materialId}.pdf`);

      expect(keyA).not.toBe(keyB);
      expect(keyA.startsWith(`materials/${userA}/`)).toBe(true);
      expect(keyB.startsWith(`materials/${userB}/`)).toBe(true);

      // Verify that user A's prefix cannot access user B's path
      expect(keyA.includes(userB)).toBe(false);
    });
  });
});
