import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";
import { encode } from "next-auth/jwt";

export interface TestUserSession {
  id: string;
  email: string;
  name: string;
}

export const DEMO_USER: TestUserSession = {
  id: "usr_demo",
  email: "demo@example.com",
  name: "Demo User",
};

let cachedDemoUser: TestUserSession | null = null;

export async function getDemoUser(): Promise<TestUserSession> {
  if (cachedDemoUser) return cachedDemoUser;
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient();
  try {
    const user = await db.user.findFirst({
      where: {
        email: { equals: "demo@example.com", mode: "insensitive" },
        deletedAt: null,
      },
      select: { id: true, email: true, name: true },
    });
    if (user?.id) {
      console.log(`[auth.fixture] Found DB demo user: ${user.id} (${user.email})`);
      cachedDemoUser = {
        id: user.id,
        email: user.email || DEMO_USER.email,
        name: user.name || DEMO_USER.name,
      };
      return cachedDemoUser;
    }

    const anyActiveUser = await db.user.findFirst({
      where: {
        deletedAt: null,
        workspaces: { some: { workspace: { deletedAt: null } } },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, email: true, name: true },
    });
    if (anyActiveUser?.id) {
      console.log(`[auth.fixture] Active seeded user in DB: ${anyActiveUser.id} (${anyActiveUser.email})`);
      cachedDemoUser = {
        id: anyActiveUser.id,
        email: anyActiveUser.email || DEMO_USER.email,
        name: anyActiveUser.name || DEMO_USER.name,
      };
      return cachedDemoUser;
    }

    throw new Error(
      "[auth.fixture] No active seeded user found in database. Run `npm run db:seed` against the isolated test database."
    );
  } finally {
    await db.$disconnect();
  }
}

export const DEFAULT_AUTH_SECRET =
  process.env.NEXTAUTH_SECRET || "zenote-development-auth-secret-key-32-chars-minimum!";

/**
 * Generates an encrypted NextAuth JWT JWE session token string.
 */
export async function createAuthToken(
  user: Partial<TestUserSession> = {},
  secret: string = DEFAULT_AUTH_SECRET
): Promise<string> {
  const baseUser = user.id ? DEMO_USER : await getDemoUser();
  const fullUser = { ...baseUser, ...user };
  const token = {
    sub: fullUser.id,
    email: fullUser.email,
    name: fullUser.name,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30 days
  };
  return await encode({ token, secret });
}

/**
 * Injects next-auth.session-token into a Playwright BrowserContext.
 */
export async function injectAuthCookie(
  context: BrowserContext,
  baseURL: string,
  user: Partial<TestUserSession> = {}
): Promise<string> {
  const sessionToken = await createAuthToken(user);
  const targetBase = baseURL || "http://127.0.0.1:3000";
  let hostname = "127.0.0.1";
  let isSecure = false;

  try {
    const urlObj = new URL(targetBase);
    hostname = urlObj.hostname;
    isSecure = urlObj.protocol === "https:";
  } catch {
    // fallback to defaults
  }

  await context.addCookies([
    {
      name: "next-auth.session-token",
      value: sessionToken,
      domain: hostname,
      path: "/",
      httpOnly: true,
      secure: isSecure,
      sameSite: "Lax",
    },
  ]);

  return sessionToken;
}

/**
 * Playwright test fixture providing a pre-authenticated session for DEMO_USER.
 * `page` is automatically authenticated.
 */
export const authedTest = base.extend<{
  sessionUser: TestUserSession;
  sessionToken: string;
}>({
  sessionUser: async ({}, use) => {
    const user = await getDemoUser();
    await use(user);
  },
  sessionToken: async ({ sessionUser }, use) => {
    const token = await createAuthToken(sessionUser);
    await use(token);
  },
  context: async ({ context, baseURL, sessionUser }, use) => {
    await injectAuthCookie(context, baseURL || "http://127.0.0.1:3000", sessionUser);
    await use(context);
  },
  request: async ({ playwright, baseURL, sessionToken }, use) => {
    const request = await playwright.request.newContext({
      baseURL: baseURL || "http://127.0.0.1:3000",
      extraHTTPHeaders: {
        Cookie: `next-auth.session-token=${sessionToken}`,
      },
    });
    await use(request);
    await request.dispose();
  },
});

/**
 * Standard unauthenticated test runner.
 */
export const unauthedTest = base;
export { expect };
