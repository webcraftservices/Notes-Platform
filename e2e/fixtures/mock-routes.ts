import type { Page, Route } from "@playwright/test";

/**
 * Deterministic route mock handlers for external integrations and AI providers.
 * Ensures Playwright tests remain hermetic and never hit external APIs or incur costs.
 */

export interface GoogleDriveStatusMock {
  connected: boolean;
  enabledOnPlan: boolean;
  email?: string;
}

export interface NoteBlockMock {
  id: string;
  kind?: string;
  type?: string;
  heading?: string | null;
  content: string | Record<string, unknown>;
  order: number;
}

export interface TopicNoteMock {
  id: string;
  topicId: string;
  title: string;
  plainText: string;
  source: string;
  blocks: NoteBlockMock[];
  updatedAt: string;
}

/**
 * Mocks the Google Drive connection status endpoint.
 */
export async function mockGoogleDriveStatus(
  page: Page,
  options: Partial<GoogleDriveStatusMock> = {}
): Promise<void> {
  const status: GoogleDriveStatusMock = {
    connected: false,
    enabledOnPlan: true,
    ...options,
  };

  await page.route("**/api/integrations/google/status**", async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(status),
    });
  });
}

/**
 * Mocks the AI conversation list/active conversation endpoint.
 * Conforms to AIChatPanel expectation: { conversation: { id, messages } }.
 */
export async function mockAiConversations(
  page: Page,
  messages: Array<{ id: string; role: "USER" | "ASSISTANT" | "SYSTEM"; content: string; createdAt?: string }> = []
): Promise<void> {
  await page.route("**/api/ai/conversations**", async (route: Route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conversation: {
            id: "conv_mock_test_123",
            messages: messages.map((m) => ({
              ...m,
              createdAt: m.createdAt ?? new Date().toISOString(),
            })),
          },
        }),
      });
    } else {
      await route.continue();
    }
  });
}

/**
 * Mocks an error when loading AI conversations.
 */
export async function mockAiConversationsError(
  page: Page,
  status = 503,
  message = "AI service temporarily unavailable"
): Promise<void> {
  await page.route("**/api/ai/conversations**", async (route: Route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify({ error: message }),
      });
    } else {
      await route.continue();
    }
  });
}

/**
 * Mocks an error when sending an AI message.
 */
export async function mockAiMessageSendError(
  page: Page,
  status = 500,
  message = "Failed to process AI message"
): Promise<void> {
  await page.route("**/api/ai/conversations/**/messages**", async (route: Route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify({ error: message }),
      });
    } else {
      await route.continue();
    }
  });
}

/**
 * Mocks a Topic Note fetch endpoint with successful note data.
 */
export async function mockTopicNoteSuccess(
  page: Page,
  topicId: string,
  overrides: Partial<TopicNoteMock> = {}
): Promise<TopicNoteMock> {
  const defaultPlainText =
    overrides.plainText ?? "Energy cannot be created or destroyed, only transformed.";
  const rawBlocks: NoteBlockMock[] = overrides.blocks ?? [
    {
      id: "block_1",
      kind: "CUSTOM",
      heading: null,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: defaultPlainText }],
          },
        ],
      },
      order: 0,
    },
  ];
  const normalizedBlocks: NoteBlockMock[] = rawBlocks.map((b) => ({
    ...b,
    kind: b.kind ?? (b.type === "heading" ? "KEY_IDEAS" : "CUSTOM"),
    heading: b.heading ?? null,
    content:
      typeof b.content === "string"
        ? {
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: b.content }],
              },
            ],
          }
        : b.content,
  }));

  const note: TopicNoteMock = {
    id: `note_${topicId}_mock`,
    topicId,
    title: "Introduction to Thermodynamics",
    plainText: defaultPlainText,
    source: "MANUAL",
    updatedAt: new Date().toISOString(),
    ...overrides,
    blocks: normalizedBlocks,
  };

  await page.route(`**/api/topics/${topicId}/note**`, async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ note }), // Wrapped in { note } as required by NoteEditor and Next.js route
    });
  });

  return note;
}

/**
 * Mocks a Topic Note fetch endpoint returning a server error (for retry testing).
 */
export async function mockTopicNoteError(
  page: Page,
  topicId: string,
  status = 500,
  errorMessage = "Internal server error"
): Promise<void> {
  await page.route(`**/api/topics/${topicId}/note**`, async (route: Route) => {
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({ error: errorMessage }),
    });
  });
}

/**
 * Mocks Processing Jobs list endpoint.
 */
export async function mockProcessingJobs(
  page: Page,
  jobs: Array<{
    id: string;
    type: string;
    status: string;
    progress: number;
    createdAt: string;
  }> = []
): Promise<void> {
  await page.route("**/api/processing-jobs**", async (route: Route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobs }),
      });
    } else {
      await route.continue();
    }
  });
}

/**
 * Configures all standard deterministic mocks for a test session.
 */
export async function setupStandardMocks(page: Page): Promise<void> {
  await mockGoogleDriveStatus(page, { connected: false, enabledOnPlan: true });
}
