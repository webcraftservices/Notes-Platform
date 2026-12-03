import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getServerSession } from "next-auth";
import { db } from "@/lib/db";
import { getSessionUser, getPrimaryWorkspace } from "@/lib/access";

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    workspaceMember: {
      findFirst: vi.fn(),
    },
    workspace: {
      create: vi.fn(),
    },
  },
}));

describe("Access Helpers Caching & Cross-Request Isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does NOT leak getSessionUser across requests in non-RSC Node runtime (React.cache undefined)", async () => {
    const userA = { id: "user-a", email: "a@example.com" };
    const userB = { id: "user-b", email: "b@example.com" };

    (getServerSession as any)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ user: userA })
      .mockResolvedValueOnce({ user: userB });

    expect(await getSessionUser()).toBeNull();
    expect(await getSessionUser()).toEqual(userA);
    expect(await getSessionUser()).toEqual(userB);
    expect(getServerSession).toHaveBeenCalledTimes(3);
  });

  it("does NOT cache getPrimaryWorkspace globally across calls in non-RSC Node runtime", async () => {
    const ws1 = { id: "ws-1", name: "Workspace 1", ownerId: "user-abc" };
    const ws2 = { id: "ws-2", name: "Workspace 2", ownerId: "user-abc" };

    (db.workspaceMember.findFirst as any)
      .mockResolvedValueOnce({ workspace: ws1 })
      .mockResolvedValueOnce({ workspace: ws2 });

    expect(await getPrimaryWorkspace("user-abc")).toEqual(ws1);
    expect(await getPrimaryWorkspace("user-abc")).toEqual(ws2);
    expect(db.workspaceMember.findFirst).toHaveBeenCalledTimes(2);
  });

  it("delegates to React.cache for per-request memoization in RSC contexts without cross-request leakage", async () => {
    vi.resetModules();

    const requestStore = new AsyncLocalStorage<Map<Function, Map<string, unknown>>>();
    const mockReactCache = vi.fn(<T extends (...args: any[]) => any>(fn: T): T => {
      return ((...args: any[]) => {
        const store = requestStore.getStore();
        if (!store) return fn(...args);
        let fnMap = store.get(fn);
        if (!fnMap) {
          fnMap = new Map<string, unknown>();
          store.set(fn, fnMap);
        }
        const key = JSON.stringify(args);
        if (fnMap.has(key)) return fnMap.get(key);
        const result = fn(...args);
        fnMap.set(key, result);
        return result;
      }) as T;
    });

    const mockGetServerSession = vi.fn();
    const mockFindFirst = vi.fn();

    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return { ...actual, cache: mockReactCache };
    });
    vi.doMock("next-auth", () => ({ getServerSession: mockGetServerSession }));
    vi.doMock("@/lib/db", () => ({
      db: {
        workspaceMember: { findFirst: mockFindFirst },
        workspace: { create: vi.fn() },
      },
    }));

    const access = await import("@/lib/access");
    expect(mockReactCache).toHaveBeenCalledTimes(3); // requireUser, getSessionUser, getPrimaryWorkspace

    const userA = { id: "user-a", email: "a@example.com" };
    const userB = { id: "user-b", email: "b@example.com" };
    mockGetServerSession
      .mockResolvedValueOnce({ user: userA })
      .mockResolvedValueOnce({ user: userB });

    // Request 1: repeated getSessionUser calls hit getServerSession only once
    await requestStore.run(new Map(), async () => {
      const r1 = await access.getSessionUser();
      const r2 = await access.getSessionUser();
      expect(r1).toBe(userA);
      expect(r2).toBe(userA);
    });

    // Request 2: fresh request scope receives userB, never userA
    await requestStore.run(new Map(), async () => {
      const r3 = await access.getSessionUser();
      expect(r3).toBe(userB);
    });
    expect(mockGetServerSession).toHaveBeenCalledTimes(2);

    const wsA = { id: "ws-a", name: "WS A", ownerId: "user-a" };
    mockFindFirst.mockResolvedValueOnce({ workspace: wsA });
    await requestStore.run(new Map(), async () => {
      const w1 = await access.getPrimaryWorkspace("user-a");
      const w2 = await access.getPrimaryWorkspace("user-a");
      expect(w1).toBe(wsA);
      expect(w2).toBe(wsA);
    });
    expect(mockFindFirst).toHaveBeenCalledTimes(1);

    vi.doUnmock("react");
    vi.doUnmock("next-auth");
    vi.doUnmock("@/lib/db");
    vi.resetModules();
  });
});
