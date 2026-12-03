/**
 * Zenote LIM-11 — Standardized E2E Selectors & Application Routes
 * Canonical public contracts matching Zenote's Next.js App Router DOM tree.
 */

export const APP_ROUTES = {
  // Public Marketing & Auth
  WELCOME: "/welcome",
  SIGN_IN: "/sign-in",
  SIGN_UP: "/sign-up",
  ONBOARDING: "/onboarding",

  // Authenticated Core App
  HOME: "/home",
  SUBJECTS: "/subjects",
  FLASHCARDS: "/flashcards",
  QUIZZES: "/quizzes",
  GROUPS: "/groups",
  MATERIALS: "/materials",
  ASSISTANT: "/assistant",
  SEARCH: "/search",
  SETTINGS: "/settings",

  // Dynamic route helpers
  subjectDetail: (subjectId: string) => `/subjects/${subjectId}`,
  topicDetail: (subjectId: string, chapterId: string, topicId: string, tab?: string) =>
    `/subjects/${subjectId}/chapters/${chapterId}/topics/${topicId}${tab ? `?tab=${tab}` : ""}`,
  quizDetail: (quizId: string) => `/quizzes/${quizId}`,
  flashcardDeckDetail: (deckId: string) => `/flashcards/${deckId}`,
  groupDetail: (groupId: string, tab?: string) =>
    `/groups/${groupId}${tab ? `?tab=${tab}` : ""}`,
  groupInvitation: (token: string) => `/invitations/${token}`,
  materialDetail: (materialId: string) => `/materials/${materialId}`,
};

export const TEST_SELECTORS = {
  // Authentication & Form Controls
  auth: {
    emailInput: 'input[name="email"], input[type="email"], #email',
    passwordInput: 'input[name="password"], input[type="password"], #password',
    nameInput: 'input[name="name"], #name',
    submitButton: 'button[type="submit"]',
    signInLink: 'a[href*="/sign-in"]',
    signUpLink: 'a[href*="/sign-up"]',
    errorAlert: '[role="alert"], .text-signal-danger, [data-testid="auth-error"]',
    userMenu: '[data-testid="user-menu"], button[aria-label="User menu"]',
    logoutButton: '[data-testid="logout-button"], button:has-text("Sign out")',
  },

  // Shell & Navigation
  shell: {
    mainContent: "main",
    sidebar: 'aside, nav[aria-label="Main Navigation"], [data-testid="desktop-sidebar"]',
    topbar: 'header, [data-testid="topbar"]',
    breadcrumbs: 'nav[aria-label="Breadcrumb"], [data-testid="breadcrumbs"]',
    breadcrumbLink: 'nav[aria-label="Breadcrumb"] a',
    breadcrumbCurrent: 'nav[aria-label="Breadcrumb"] [aria-current="page"], nav[aria-label="Breadcrumb"] span:last-child',
    mobileMenuButton: 'button[aria-label="Open navigation"], button[aria-label="Open menu"], [data-testid="mobile-menu-toggle"]',
    mobileDrawer: '[role="dialog"][data-state="open"], [data-testid="mobile-nav-drawer"]',
    mobileDrawerClose: 'button[aria-label="Close menu"], button[aria-label="Close"], button:has(svg.lucide-x), [role="dialog"] button:has(svg)',
    notificationBell: 'button[aria-label*="Notification"], [data-testid="notification-bell"]',
    notificationBadge: '[data-testid="notification-badge"], .bg-signal-danger',
    themeToggle: 'button[aria-label="Toggle theme"], [data-testid="theme-toggle"]',
    errorBoundaryCard: '[data-testid="error-boundary-card"], div:has(> h2:has-text("couldn\'t display this page"))',
    retryButton: 'button:has-text("Try again"), button:has-text("Retry")',
  },

  // Command Palette & Search
  search: {
    triggerButton: 'button[aria-label="Search"], [data-testid="command-palette-trigger"]',
    paletteInput: '[cmdk-input], input[placeholder*="Type a command or search"]',
    paletteList: '[cmdk-list]',
    paletteItem: '[cmdk-item]',
    searchPageInput: 'input[placeholder*="Search notes"], input[type="search"]',
    searchResults: '[data-testid="search-results"]',
    searchResultItem: '[data-testid="search-result-item"]',
  },

  // Notes & Topic Editor
  notes: {
    editorContainer: '[data-testid="note-editor"], .note-editor',
    titleInput: '[data-testid="note-title-input"], input[placeholder="Untitled Note"]',
    tiptapEditor: '.tiptap, [contenteditable="true"]',
    saveIndicator:
      '[data-testid="save-indicator"], span:has-text("All changes saved"), span:has-text("Saved"), span:has-text("Saving"), span:has-text("Couldn\'t save")',
    generateAiNotesButton: 'button:has-text("Generate AI Notes"), [data-testid="generate-ai-notes-btn"]',
    errorCard: '[data-testid="note-editor-error"], [data-testid="note-error-card"], [data-testid="error-card"]',
    retryButton: 'button:has-text("Retry")',
    loader: '.animate-spin',
  },

  // Topic Tabs
  topicTabs: {
    tabList: '[role="tablist"]',
    tab: '[role="tab"]',
    overviewTab: '[role="tab"][value="overview"], [role="tab"]:has-text("Overview")',
    notesTab: '[role="tab"][value="notes"], [role="tab"]:has-text("Notes")',
    materialsTab: '[role="tab"][value="materials"], [role="tab"]:has-text("Materials")',
    transcriptTab: '[role="tab"][value="transcript"], [role="tab"]:has-text("Transcript")',
    aiChatTab: '[role="tab"][value="chat"], [role="tab"]:has-text("AI Chat")',
    studyToolsTab: '[role="tab"][value="study"], [role="tab"]:has-text("Study Tools")',
    tabContent: '[role="tabpanel"]',
  },

  // AI Assistant & Chat
  ai: {
    chatPanel: '[data-testid="ai-chat-panel"]',
    messageList: '[data-testid="ai-message-list"]',
    messageItem: '[data-testid="ai-message-item"]',
    promptTextarea: 'textarea[placeholder*="Ask"], textarea[name="prompt"]',
    sendButton: 'button[aria-label="Send message"], button:has-text("Send")',
    retryMessageButton: 'button:has-text("Retry"), [data-testid="retry-message-btn"]',
    errorCard: '[data-testid="ai-error-card"]',
    loader: '.animate-spin',
  },

  // Flashcards & Active Recall
  flashcards: {
    startReviewButton: '[data-testid="start-review-button"], button:has-text("Review"), button:has-text("Study Deck")',
    flipCardButton: '[data-testid="flip-card-button"], button:has-text("Show Answer"), button:has-text("Reveal answer")',
    ratingAgainButton: 'button:has-text("Again")',
    ratingHardButton: 'button:has-text("Hard")',
    ratingGoodButton: 'button:has-text("Good")',
    ratingEasyButton: 'button:has-text("Easy")',
    deckCard: '[data-testid="flashcard-deck-card"]',
    newDeckButton: 'button:has-text("New Deck"), button:has-text("Create Deck")',
  },

  // Quizzes & Assessments
  quizzes: {
    quizCard: '[data-testid="quiz-card"]',
    generateQuizButton: 'button:has-text("Generate Quiz"), [data-testid="generate-quiz-btn"]',
    questionCard: '[data-testid="quiz-question"]',
    optionButton: '[data-testid="quiz-option"], [role="radio"]',
    submitButton: 'button:has-text("Submit"), button:has-text("Complete Quiz")',
    scoreSummary: '[data-testid="quiz-score-summary"]',
  },

  // Groups & Collaboration
  groups: {
    newGroupButton: 'button:has-text("New Group"), button:has-text("Create Group")',
    groupCard: '[data-testid="group-card"]',
    groupTabs: '[role="tablist"]',
    actionsMenuTrigger: 'button[aria-label="Group actions"], [data-testid="group-actions-menu"]',
    deleteGroupButton: 'button:has-text("Delete group"), [role="menuitem"]:has-text("Delete group")',
    inviteMemberButton: 'button:has-text("Invite member")',
    memberRoleBadge: '[data-testid="member-role-badge"]',
  },

  // Dashboard & Widgets
  dashboard: {
    greeting: '[data-testid="dashboard-greeting"], h1',
    quickActions: '[data-testid="quick-actions"]',
    studyActivityWidget: '[data-testid="study-activity-widget"]',
    aiProcessingWidget: '[data-testid="ai-processing-widget"]',
    recentSubjects: '[data-testid="recent-subjects"]',
    statCard: '[data-testid="stat-card"]',
  },

  // Dialogs & Modals
  dialog: {
    content: '[role="dialog"]',
    overlay: 'div[data-state="open"][aria-hidden="true"].fixed.inset-0, [data-radix-dialog-overlay]',
    closeButton: 'button[aria-label="Close"], button:has-text("Cancel")',
    confirmDangerButton: 'button.bg-signal-danger, button[data-variant="danger"]',
    confirmCancelButton: 'button:has-text("Cancel")',
  },

  // Settings & Integrations
  settings: {
    googleDriveCard: '[data-testid="google-drive-card"]',
    connectGoogleDriveButton: 'section:has-text("Connected accounts") button:has-text("Connect"), button:has-text("Connect Google Drive")',
    disconnectGoogleDriveButton: 'button:has-text("Disconnect")',
    themeSelector: '[data-testid="theme-selector"]',
    billingCard: '[data-testid="billing-card"]',
  },
};
