/**
 * Zenote LIM-11 — E2E Test Fixtures & Compatibility Layer
 */

export interface TestUser {
  id: string;
  email: string;
  name: string;
  password: string;
}

export function generateTestUser(prefix = "e2e_user"): TestUser {
  const unique = Math.random().toString(36).substring(2, 9);
  return {
    id: `usr_${prefix}_${unique}`,
    email: `${prefix}_${unique}@zenote.test`,
    name: `Test User ${unique}`,
    password: `P@ssword_${unique}!123`,
  };
}

export { TEST_SELECTORS, APP_ROUTES } from "./test-selectors";
export { authedTest, unauthedTest, DEMO_USER, createAuthToken, injectAuthCookie } from "./auth.fixture";
export {
  mockGoogleDriveStatus,
  mockAiConversations,
  mockAiConversationsError,
  mockAiMessageSendError,
  mockTopicNoteSuccess,
  mockTopicNoteError,
  mockProcessingJobs,
  setupStandardMocks,
} from "./mock-routes";
