import { beforeEach, describe, expect, it, vi } from "vitest";

const accessMocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
}));
vi.mock("@/lib/access", () => accessMocks);

const googleConnMocks = vi.hoisted(() => ({
  getGoogleConnectionStatus: vi.fn(),
}));
vi.mock("@/lib/google-connection", () => googleConnMocks);

const planMocks = vi.hoisted(() => ({
  getUserSubscriptionPlan: vi.fn(),
  getPlanLimits: vi.fn(),
}));
vi.mock("@/lib/plans", () => planMocks);

import { GET } from "../route";

describe("GET /api/integrations/google/status resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns UNAUTHORIZED 401 if user session is absent", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce(null);

    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns full status with enabledOnPlan when connected and entitled", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce({ id: "user-1", email: "user@test.com" });
    googleConnMocks.getGoogleConnectionStatus.mockResolvedValueOnce({
      connected: true,
      email: "google@test.com",
      syncStatus: "IDLE",
    });
    planMocks.getUserSubscriptionPlan.mockResolvedValueOnce({ plan: "PRO" });
    planMocks.getPlanLimits.mockReturnValueOnce({
      advancedFeatures: { googleDriveSync: true },
    });

    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      connected: true,
      email: "google@test.com",
      syncStatus: "IDLE",
      enabledOnPlan: true,
    });
  });

  it("never throws HTTP 500 when getGoogleConnectionStatus or subscription lookup fails on unmigrated accounts", async () => {
    accessMocks.getSessionUser.mockResolvedValueOnce({ id: "user-unmigrated", email: "unmigrated@test.com" });
    googleConnMocks.getGoogleConnectionStatus.mockRejectedValueOnce(
      new Error('column "watchChannelId" does not exist')
    );
    planMocks.getUserSubscriptionPlan.mockRejectedValueOnce(
      new Error('column "externalSubscriptionId" does not exist')
    );

    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      connected: false,
      enabledOnPlan: false,
    });
  });
});
