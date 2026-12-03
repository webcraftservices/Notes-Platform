import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { setupNoteGenerationPolling } from "@/components/notes/generate-ai-notes-button";

describe("Stream vs Polling Harmony in setupNoteGenerationPolling", () => {
  let mockEventSourceInstances: any[] = [];

  class MockEventSource {
    url: string;
    listeners: Record<string, ((event: any) => void)[]> = {};
    onerror: (() => void) | null = null;
    closed = false;

    constructor(url: string) {
      this.url = url;
      mockEventSourceInstances.push(this);
    }

    addEventListener(event: string, cb: (event: any) => void) {
      this.listeners[event] = this.listeners[event] || [];
      this.listeners[event].push(cb);
    }

    emit(event: string, data: any) {
      const cbs = this.listeners[event] || [];
      for (const cb of cbs) {
        cb({ data: JSON.stringify(data) });
      }
    }

    close() {
      this.closed = true;
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockEventSourceInstances = [];
    (globalThis as any).EventSource = MockEventSource;
  });

  afterEach(() => {
    delete (globalThis as any).EventSource;
    vi.restoreAllMocks();
  });

  it("does not start polling interval while SSE stream is actively connected", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ job: { id: "job-1", status: "RUNNING" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const onUpdate = vi.fn();
    const cleanup = setupNoteGenerationPolling({
      jobId: "job-1",
      intervalMs: 1000,
      onUpdate,
    });

    expect(mockEventSourceInstances.length).toBe(1);
    const es = mockEventSourceInstances[0];
    expect(es.closed).toBe(false);

    // Advance time by 3 seconds — since SSE is active, no polling fetch should occur
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock).not.toHaveBeenCalled();

    // SSE emits a status update
    es.emit("job-status", { job: { id: "job-1", status: "RUNNING", error: null } });
    expect(onUpdate).toHaveBeenCalledWith({ id: "job-1", status: "RUNNING", error: null });

    // Still no polling fetch
    expect(fetchMock).not.toHaveBeenCalled();

    cleanup();
    expect(es.closed).toBe(true);
  });

  it("activates polling strictly as a fallback when SSE reports an error", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ job: { id: "job-2", status: "RUNNING" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const cleanup = setupNoteGenerationPolling({
      jobId: "job-2",
      intervalMs: 1000,
    });

    expect(mockEventSourceInstances.length).toBe(1);
    const es = mockEventSourceInstances[0];

    // Trigger SSE error
    es.onerror?.();
    expect(es.closed).toBe(true);

    // Now fallback polling should be active
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    cleanup();
  });

  it("closes SSE and terminates polling when terminal status is received", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const onSucceeded = vi.fn();
    const cleanup = setupNoteGenerationPolling({
      jobId: "job-3",
      intervalMs: 1000,
      onSucceeded,
    });

    const es = mockEventSourceInstances[0];
    es.emit("job-status", { job: { id: "job-3", status: "SUCCEEDED", error: null } });

    expect(onSucceeded).toHaveBeenCalledTimes(1);
    expect(es.closed).toBe(true);

    // Advance time further — should not poll
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).not.toHaveBeenCalled();

    cleanup();
  });
});
