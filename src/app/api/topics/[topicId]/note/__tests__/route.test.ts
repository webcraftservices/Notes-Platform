import { beforeEach, describe, expect, it, vi } from "vitest";

const accessMocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  getAccessibleTopic: vi.fn(),
  NotAuthorizedError: class NotAuthorizedError extends Error {
    constructor() {
      super("Not authorized");
      this.name = "NotAuthorizedError";
    }
  },
}));
vi.mock("@/lib/access", () => accessMocks);

const noteMocks = vi.hoisted(() => ({
  getOrCreateTopicNote: vi.fn(),
}));
vi.mock("@/lib/notes", () => noteMocks);

import { GET } from "../route";

describe("GET /api/topics/[topicId]/note resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns UNAUTHORIZED 401 if user session is absent", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce(null);

    const res = await GET(new Request("http://localhost"), { params: Promise.resolve({ topicId: "top-1" }) });
    expect(res.status).toBe(401);
  });

  it("returns NOT_FOUND 404 if topic is inaccessible or deleted", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce({ id: "user-1" });
    accessMocks.getAccessibleTopic.mockResolvedValueOnce(null);

    const res = await GET(new Request("http://localhost"), { params: Promise.resolve({ topicId: "top-missing" }) });
    expect(res.status).toBe(404);
  });

  it("returns FORBIDDEN 403 when NotAuthorizedError is raised", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce({ id: "user-1" });
    accessMocks.getAccessibleTopic.mockResolvedValueOnce({ id: "top-1", name: "Topic 1" });
    noteMocks.getOrCreateTopicNote.mockRejectedValueOnce(new accessMocks.NotAuthorizedError());

    const res = await GET(new Request("http://localhost"), { params: Promise.resolve({ topicId: "top-1" }) });
    expect(res.status).toBe(403);
  });

  it("returns note object on successful topic note resolution", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce({ id: "user-1" });
    accessMocks.getAccessibleTopic.mockResolvedValueOnce({ id: "top-1", name: "Topic 1" });
    const mockNote = {
      id: "note-1",
      topicId: "top-1",
      title: "Topic 1",
      blocks: [],
    };
    noteMocks.getOrCreateTopicNote.mockResolvedValueOnce(mockNote);

    const res = await GET(new Request("http://localhost"), { params: Promise.resolve({ topicId: "top-1" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ note: mockNote });
  });
});
