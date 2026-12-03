import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const user = {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
  };
  const profile = {
    upsert: vi.fn().mockResolvedValue({}),
  };
  const subscription = {
    findUnique: vi.fn(),
    upsert: vi.fn().mockResolvedValue({ id: "sub-1", plan: "FREE" }),
  };
  const workspaceMember = {
    findFirst: vi.fn(),
  };
  const workspace = {
    create: vi.fn(),
    findFirst: vi.fn(),
  };

  return {
    user,
    profile,
    subscription,
    workspaceMember,
    workspace,
    $transaction: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ db }));

import {
  getUserSubscriptionPlan,
  getUserPlanLimits,
  resolveEffectivePlanTier,
  DEFAULT_SUBSCRIPTION_INFO,
} from "@/lib/plans";
import { getPrimaryWorkspace, NotAuthorizedError } from "@/lib/access";
import { provisionNewUser } from "@/lib/provision";
import { authOptions } from "@/lib/auth";

describe("Authentication & Provisioning Resilience", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
      return callback(db);
    });
  });

  describe("getUserSubscriptionPlan", () => {
    it("returns user's plan and status when subscription record exists", async () => {
      db.subscription.findUnique.mockResolvedValueOnce({
        plan: "STUDENT",
        status: "ACTIVE",
      });

      const result = await getUserSubscriptionPlan("user-1");

      expect(db.subscription.findUnique).toHaveBeenCalledWith({
        where: { userId: "user-1" },
        select: {
          plan: true,
          status: true,
          billingInterval: true,
          cancelAtPeriodEnd: true,
          currentPeriodStart: true,
          currentPeriodEnd: true,
          entitlementCycleStart: true,
          entitlementCycleEnd: true,
          graceUntil: true,
        },
      });
      expect(result).toMatchObject({ plan: "STUDENT", canonicalPlan: "PLUS", status: "ACTIVE" });
    });

    it("gracefully falls back to DEFAULT_SUBSCRIPTION_INFO when record is null", async () => {
      db.subscription.findUnique.mockResolvedValueOnce(null);

      const result = await getUserSubscriptionPlan("user-no-sub");

      expect(result).toEqual(DEFAULT_SUBSCRIPTION_INFO);
    });

    it("gracefully catches database schema mismatch (e.g. column 42703 error) and falls back to FREE without throwing", async () => {
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      db.subscription.findUnique.mockRejectedValueOnce(
        new Error('column Subscription.externalSubscriptionId does not exist')
      );

      const result = await getUserSubscriptionPlan("user-schema-mismatch");

      expect(result).toEqual(DEFAULT_SUBSCRIPTION_INFO);
      expect(consoleWarnSpy).toHaveBeenCalled();
      consoleWarnSpy.mockRestore();
    });

    it("returns DEFAULT_SUBSCRIPTION_INFO immediately for empty userId", async () => {
      const result = await getUserSubscriptionPlan("");
      expect(result).toEqual(DEFAULT_SUBSCRIPTION_INFO);
      expect(db.subscription.findUnique).not.toHaveBeenCalled();
    });
  });

  describe("getUserPlanLimits", () => {
    it("returns Free plan limits when subscription query fails", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      db.subscription.findUnique.mockRejectedValueOnce(new Error("DB connection dropped"));

      const limits = await getUserPlanLimits("user-db-err");

      expect(limits.label).toBe("Free");
      expect(limits.storageBytes).toBe(500 * 1024 * 1024);
      expect(limits.advancedFeatures.aiTutor).toBe(true);
      expect(limits.advancedFeatures.googleDriveSync).toBe(false);
    });

    it("returns Pro plan limits when subscription is PRO and ACTIVE", async () => {
      db.subscription.findUnique.mockResolvedValueOnce({
        plan: "PRO",
        status: "ACTIVE",
      });

      const limits = await getUserPlanLimits("user-pro");

      expect(limits.label).toBe("Pro");
      expect(limits.advancedFeatures.aiTutor).toBe(true);
      expect(limits.advancedFeatures.googleDriveSync).toBe(true);
    });

    it("falls back to Free limits when subscription is CANCELLED", async () => {
      db.subscription.findUnique.mockResolvedValueOnce({
        plan: "PRO",
        status: "CANCELLED",
      });

      const limits = await getUserPlanLimits("user-cancelled");

      expect(limits.label).toBe("Free");
      expect(limits.advancedFeatures.aiTutor).toBe(true);
      expect(limits.advancedFeatures.googleDriveSync).toBe(false);
    });
  });

  describe("resolveEffectivePlanTier", () => {
    it("resolves null/undefined to FREE", () => {
      expect(resolveEffectivePlanTier(null)).toBe("FREE");
      expect(resolveEffectivePlanTier(undefined)).toBe("FREE");
    });

    it("resolves CANCELLED status to FREE", () => {
      expect(resolveEffectivePlanTier({ plan: "PRO", status: "CANCELLED" })).toBe("FREE");
    });

    it("resolves ACTIVE subscription to its tier", () => {
      expect(resolveEffectivePlanTier({ plan: "STUDENT", status: "ACTIVE" })).toBe("STUDENT");
      expect(resolveEffectivePlanTier({ plan: "TEAM", status: "ACTIVE" })).toBe("TEAM");
    });
  });

  describe("getPrimaryWorkspace self-healing", () => {
    it("returns existing workspace if membership is present", async () => {
      const mockWorkspace = { id: "ws-existing", name: "Existing Workspace" };
      db.workspaceMember.findFirst.mockResolvedValueOnce({
        id: "mem-1",
        workspace: mockWorkspace,
      });

      const ws = await getPrimaryWorkspace("user-with-ws");

      expect(ws).toEqual(mockWorkspace);
      expect(db.workspace.create).not.toHaveBeenCalled();
    });

    it("self-heals and auto-provisions a workspace when user has no workspace membership", async () => {
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      db.workspaceMember.findFirst.mockResolvedValueOnce(null);
      db.user.findFirst.mockResolvedValueOnce({ id: "user-orphan" });
      const autoWs = { id: "ws-healed", name: "My Workspace", ownerId: "user-orphan" };
      db.workspace.create.mockResolvedValueOnce(autoWs);

      const ws = await getPrimaryWorkspace("user-orphan");

      expect(ws).toEqual(autoWs);
      expect(db.user.findFirst).toHaveBeenCalledWith({
        where: { id: "user-orphan", deletedAt: null },
        select: { id: true },
      });
      expect(db.workspace.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: "My Workspace",
            ownerId: "user-orphan",
            mode: "STUDY",
            members: { create: { userId: "user-orphan", role: "OWNER" } },
          }),
        })
      );
      consoleWarnSpy.mockRestore();
    });

    it("fails closed with NotAuthorizedError and never provisions a workspace for soft-deleted or nonexistent users", async () => {
      db.workspaceMember.findFirst.mockResolvedValueOnce(null);
      db.user.findFirst.mockResolvedValueOnce(null);

      await expect(getPrimaryWorkspace("usr_soft_deleted")).rejects.toBeInstanceOf(
        NotAuthorizedError
      );
      expect(db.user.findFirst).toHaveBeenCalledWith({
        where: { id: "usr_soft_deleted", deletedAt: null },
        select: { id: true },
      });
      expect(db.workspace.create).not.toHaveBeenCalled();
      expect(db.workspace.findFirst).not.toHaveBeenCalled();
    });

    it("rejects empty or whitespace userId with NotAuthorizedError without querying DB", async () => {
      await expect(getPrimaryWorkspace("")).rejects.toBeInstanceOf(NotAuthorizedError);
      await expect(getPrimaryWorkspace("   ")).rejects.toBeInstanceOf(NotAuthorizedError);
      expect(db.workspaceMember.findFirst).not.toHaveBeenCalled();
      expect(db.user.findFirst).not.toHaveBeenCalled();
      expect(db.workspace.create).not.toHaveBeenCalled();
      expect(db.workspace.findFirst).not.toHaveBeenCalled();
    });

    it("recovers via retry workspaceMember.findFirst on concurrent workspace creation race", async () => {
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const raceWs = { id: "ws-race", name: "My Workspace", ownerId: "user-race" };
      db.workspaceMember.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "mem-race", workspace: raceWs });
      db.user.findFirst.mockResolvedValueOnce({ id: "user-race" });
      db.workspace.create.mockRejectedValueOnce(new Error("Unique constraint failed"));

      const ws = await getPrimaryWorkspace("user-race");

      expect(ws).toEqual(raceWs);
      expect(db.workspaceMember.findFirst).toHaveBeenCalledTimes(2);
      expect(db.workspace.findFirst).not.toHaveBeenCalled();
      consoleWarnSpy.mockRestore();
    });

    it("fails closed with NotAuthorizedError on Prisma P2003 foreign key violation and never falls back to another tenant workspace", async () => {
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      db.workspaceMember.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      db.user.findFirst.mockResolvedValueOnce({ id: "usr_nonexistent_p2003" });
      db.workspace.create.mockRejectedValueOnce(
        Object.assign(new Error("Foreign key constraint failed on Workspace_ownerId_fkey"), {
          code: "P2003",
        })
      );

      await expect(getPrimaryWorkspace("usr_nonexistent_p2003")).rejects.toBeInstanceOf(
        NotAuthorizedError
      );
      expect(db.workspace.findFirst).not.toHaveBeenCalled();
      consoleWarnSpy.mockRestore();
    });

    it("rethrows generic DB errors when workspace creation fails and retry returns null", async () => {
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      db.workspaceMember.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      db.user.findFirst.mockResolvedValueOnce({ id: "user-db-error" });
      db.workspace.create.mockRejectedValueOnce(new Error("Connection reset by peer"));

      await expect(getPrimaryWorkspace("user-db-error")).rejects.toThrow(
        "Connection reset by peer"
      );
      expect(db.workspace.findFirst).not.toHaveBeenCalled();
      consoleWarnSpy.mockRestore();
    });
  });

  describe("provisionNewUser safety & projection", () => {
    it("creates profile, workspace, and selectively projected subscription", async () => {
      db.workspaceMember.findFirst.mockResolvedValueOnce(null);
      db.workspace.create.mockResolvedValueOnce({ id: "ws-new" });

      await provisionNewUser("user-new-flow");

      expect(db.profile.upsert).toHaveBeenCalledWith({
        where: { userId: "user-new-flow" },
        update: {},
        create: { userId: "user-new-flow" },
      });

      expect(db.workspace.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            ownerId: "user-new-flow",
          }),
        })
      );

      // Ensures selective projection { id: true, plan: true } is passed to avoid requesting unmigrated columns
      expect(db.subscription.upsert).toHaveBeenCalledWith({
        where: { userId: "user-new-flow" },
        update: {},
        create: { userId: "user-new-flow", plan: "FREE" },
        select: { id: true, plan: true },
      });
    });
  });

  describe("authOptions OAuth createUser safety", () => {
    it("safely invokes createUser hook and catches failures without crashing OAuth flow", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      db.profile.upsert.mockRejectedValueOnce(new Error("Transient provisioning failure"));

      // Call the createUser event handler defined in authOptions
      const createUserHandler = authOptions.events?.createUser;
      expect(createUserHandler).toBeDefined();

      // Must not throw uncaught error
      await expect(
        createUserHandler!({ user: { id: "oauth-user-1", email: "test@gmail.com" } as any })
      ).resolves.not.toThrow();

      expect(consoleErrorSpy).toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });
});
