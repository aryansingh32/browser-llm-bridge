import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../config.js';
import { getBrowser, isChromeCdpAvailable } from '../chrome.js';
import { isValidEnvelope, parseEnvelope } from '../envelope.js';
import { browserSessionLogInfo } from '../session-router.js';

class AsyncMutex {
  constructor() {
    this.current = Promise.resolve();
  }

  async run(fn) {
    const previous = this.current;
    let release;
    this.current = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

class AsyncSemaphore {
  constructor(limit) {
    this.limit = Math.max(1, Number(limit) || 1);
    this.active = 0;
    this.queue = [];
  }

  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.queue.push(resolve);
    }).then(() => {
      this.active += 1;
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  stats() {
    return {
      limit: this.limit,
      active: this.active,
      queued: this.queue.length
    };
  }
}

export const service = {
  id: 'chatgpt',
  displayName: 'ChatGPT Web',
  family: 'chatgpt-browser',
  backend: 'chatgpt-browser-cdp',
  ownedBy: 'local-chatgpt-browser',
  defaultBaseUrl: 'https://chatgpt.com',
  defaultModelId: 'browser-llm-bridge',
  defaultAuthMode: 'optional',
  supportsAnonymous: true,
  profileRootName: 'browser-llm-bridge',
  notes: 'Initial and currently only implemented browser service adapter. Supports logged-in and anonymous ChatGPT web sessions when the site allows anonymous access.'
};

function getServiceBaseUrl() {
  return config.SERVICE_BASE_URL ?? service.defaultBaseUrl;
}

const requestLimiter = new AsyncSemaphore(config.BROWSER_MAX_PARALLEL_REQUESTS);
const sessions = new Map();

const assistantSelectors = [
  '[data-message-author-role="assistant"]',
  'article:has([data-message-author-role="assistant"])',
  'main article'
];

const promptSelectors = [
  'textarea[data-testid="prompt-textarea"]',
  'div[contenteditable="true"][data-testid="prompt-textarea"]',
  'textarea[placeholder*="Message"]',
  'div[contenteditable="true"][aria-label*="Message"]',
  'div[contenteditable="true"]'
];

const stopSelectors = [
  '[data-testid="stop-button"]',
  'button[aria-label*="Stop"]',
  'button:has-text("Stop")'
];

export async function health() {
  cleanupExpiredSessions();
  return {
    cdp_available: await isChromeCdpAvailable(),
    conversation_mode: config.BROWSER_CONVERSATION_MODE,
    active_browser_sessions: sessions.size,
    close_tab_after_response: config.BROWSER_CLOSE_TAB_AFTER_RESPONSE,
    max_parallel_requests: requestLimiter.stats(),
    auth_mode: getAuthMode(),
    supports_anonymous: service.supportsAnonymous
  };
}

export async function resetSession() {
  const closeTasks = [];
  for (const state of sessions.values()) {
    closeTasks.push(closeSessionState(state));
  }
  sessions.clear();
  await Promise.allSettled(closeTasks);
}

export async function sendPrompt(prompt, { browserSession } = {}) {
  const session = normalizeBrowserSession(browserSession);
  cleanupExpiredSessions();

  if (session.mode === 'per_session' && session.key) {
    const { state, created } = getOrCreateSessionState(session.key);
    logBrowserSessionAction(session, created ? 'create_session_chat' : 'reuse_session_chat');
    return state.mutex.run(async () => requestLimiter.run(async () => {
      state.lastUsedAt = Date.now();
      const page = await state.pagePromise;
      const envelope = await sendPromptOnPage(page, prompt);
      state.lastUsedAt = Date.now();
      return envelope;
    }));
  }

  logBrowserSessionAction(session, 'create_disposable_chat');
  return requestLimiter.run(async () => {
    const page = await createChatPage();
    try {
      return await sendPromptOnPage(page, prompt);
    } finally {
      if (config.BROWSER_CLOSE_TAB_AFTER_RESPONSE) {
        await page.close().catch(() => {});
        logBrowserSessionAction(session, 'close_disposable_chat');
      }
    }
  });
}

function normalizeBrowserSession(browserSession) {
  if (browserSession?.mode === 'per_session' && typeof browserSession.key === 'string' && browserSession.key.trim()) {
    return {
      ...browserSession,
      mode: 'per_session',
      key: browserSession.key.trim(),
      source: browserSession.source ?? 'unknown'
    };
  }

  return {
    ...(browserSession ?? {}),
    mode: 'per_request',
    key: browserSession?.key ?? null,
    source: browserSession?.source ?? 'fallback'
  };
}

function getOrCreateSessionState(key) {
  const existing = sessions.get(key);
  if (existing) return { state: existing, created: false };

  const state = {
    key,
    mutex: new AsyncMutex(),
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    pagePromise: createChatPage()
  };
  sessions.set(key, state);
  return { state, created: true };
}

function logBrowserSessionAction(session, action) {
  if (!config.LOG_SESSION_ROUTING) return;
  const info = browserSessionLogInfo(session);
  console.info([
    '[browser-session]',
    `service=${service.id}`,
    `action=${action}`,
    `effective=${info.effective_mode}`,
    `source=${info.session_source}`,
    `session_key_hash=${info.session_key_hash ?? 'none'}`,
    `active_sessions=${sessions.size}`,
    `close_disposable=${config.BROWSER_CLOSE_TAB_AFTER_RESPONSE}`
  ].join(' '));
}

function cleanupExpiredSessions() {
  const ttlMs = config.BROWSER_SESSION_IDLE_TTL_SECONDS * 1000;
  const now = Date.now();
  for (const [key, state] of sessions.entries()) {
    if (now - state.lastUsedAt <= ttlMs) continue;
    sessions.delete(key);
    closeSessionState(state).catch(() => {});
  }
}

async function closeSessionState(state) {
  try {
    const page = await state.pagePromise;
    await page.close().catch(() => {});
  } catch {
    // ignore broken session pages during cleanup/reset
  }
}

async function sendPromptOnPage(page, prompt) {
  const beforeCount = await assistantMessageCount(page);
  await fillAndSendPrompt(page, prompt);
  const raw = await waitForAssistantResponse(page, beforeCount);
  return await parseOrRepairEnvelope(page, raw);
}

async function parseOrRepairEnvelope(page, raw, maxRepairAttempts = 2) {
  let envelope = parseEnvelope(raw);
  let previousRaw = raw;

  for (let attempt = 1; attempt <= maxRepairAttempts && !isValidEnvelope(envelope); attempt += 1) {
    const repairPrompt = buildJsonRepairPrompt(previousRaw, envelope, attempt, maxRepairAttempts);
    const beforeCount = await assistantMessageCount(page);
    await fillAndSendPrompt(page, repairPrompt);
    previousRaw = await waitForAssistantResponse(page, beforeCount);
    envelope = parseEnvelope(previousRaw);
  }

  if (!isValidEnvelope(envelope)) {
    const error = new Error(`Browser service did not return a valid JSON envelope after ${maxRepairAttempts} repair attempt(s). Last parse error: ${envelope.parse_error ?? 'invalid envelope shape'}`);
    error.status = 502;
    error.code = 'invalid_browser_json_envelope';
    error.raw_response = previousRaw;
    throw error;
  }

  return envelope;
}

function buildJsonRepairPrompt(previousRaw, envelope, attempt, maxRepairAttempts) {
  return [
    `Your previous response was not a valid Browser LLM Bridge JSON envelope. Repair attempt ${attempt} of ${maxRepairAttempts}.`,
    '',
    `Validation error: ${envelope?.parse_error ?? 'invalid envelope shape'}`,
    '',
    'Previous response:',
    String(previousRaw ?? '').slice(0, 12000),
    '',
    'Return exactly one valid JSON object and no Markdown fences.',
    '',
    'Allowed final answer envelope:',
    '{"kind":"final","content":"text to return to the coding harness"}',
    '',
    'Allowed tool-call envelope:',
    '{"kind":"tool_calls","tool_calls":[{"id":"call_unique_id","name":"tool_name_from_current_request_tools","arguments":{}}]}',
    '',
    'Do not add prose outside the JSON object.'
  ].join('\n');
}

async function createChatPage() {
  const browser = await getBrowser({ startUrl: getServiceBaseUrl() });
  const contexts = browser.contexts();
  const context = contexts[0] ?? await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(config.BROWSER_ACTION_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(config.BROWSER_ACTION_TIMEOUT_MS);
  await page.goto(getServiceBaseUrl(), { waitUntil: 'domcontentloaded' });
  await enforceAuthPolicy(page);
  await waitForPromptInput(page);
  return page;
}

function getAuthMode() {
  return config.SERVICE_AUTH_MODE ?? service.defaultAuthMode ?? 'optional';
}

async function isLoginRequiredPage(page) {
  const url = page.url();
  if (/\/auth\/(login|signup)/i.test(url)) return true;

  const promptVisible = await hasPromptInput(page);
  if (promptVisible) return false;

  return page.locator('text=/^(Log in|Sign up)$/i').first().isVisible().catch(() => false);
}

async function enforceAuthPolicy(page) {
  if (getAuthMode() !== 'required') return;
  if (await isLoginRequiredPage(page)) {
    throw new Error('The configured browser service is not logged in, and SERVICE_AUTH_MODE=required. Log in manually in the dedicated Chrome profile or set SERVICE_AUTH_MODE=optional.');
  }
}

async function hasPromptInput(page) {
  for (const selector of promptSelectors) {
    const locator = page.locator(selector).last();
    if (await locator.isVisible().catch(() => false)) return true;
  }
  return false;
}

async function waitForPromptInput(page) {
  const deadline = Date.now() + config.BROWSER_ACTION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await enforceAuthPolicy(page);
    for (const selector of promptSelectors) {
      const locator = page.locator(selector).last();
      if (await locator.isVisible().catch(() => false)) return locator;
    }
    await delay(500);
  }

  const authHint = getAuthMode() === 'optional'
    ? ' The site may have changed, the anonymous prompt may be unavailable, or the dedicated profile may need a manual login.'
    : ' The dedicated profile must be logged in because SERVICE_AUTH_MODE=required.';
  throw new Error(`Could not find ChatGPT prompt input.${authHint}`);
}

async function fillAndSendPrompt(page, prompt) {
  const input = await waitForPromptInput(page);
  await input.click({ timeout: config.BROWSER_ACTION_TIMEOUT_MS });

  // Playwright fill works for both textarea and most contenteditable prompt boxes.
  await input.fill(prompt).catch(async () => {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(prompt);
  });

  // Prefer the real send button when available; Enter is kept as fallback.
  const sendButton = page.locator('[data-testid="send-button"], button[aria-label*="Send"], button:has-text("Send")').last();
  if (await sendButton.isVisible().catch(() => false)) {
    await sendButton.click().catch(async () => page.keyboard.press('Enter'));
  } else {
    await page.keyboard.press('Enter');
  }
}

async function assistantMessageCount(page) {
  return page.evaluate((selectors) => {
    for (const selector of selectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (nodes.length > 0) return nodes.length;
    }
    return 0;
  }, assistantSelectors).catch(() => 0);
}

async function lastAssistantText(page) {
  return page.evaluate((selectors) => {
    for (const selector of selectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (nodes.length > 0) return nodes[nodes.length - 1].innerText || nodes[nodes.length - 1].textContent || '';
    }
    return '';
  }, assistantSelectors).catch(() => '');
}

async function anyStopButtonVisible(page) {
  for (const selector of stopSelectors) {
    if (await page.locator(selector).first().isVisible().catch(() => false)) return true;
  }
  return false;
}

async function waitForAssistantResponse(page, beforeCount) {
  const deadline = Date.now() + config.BROWSER_MAX_RESPONSE_WAIT_MS;
  let lastText = '';
  let lastChangedAt = Date.now();
  let sawNewAssistant = false;

  while (Date.now() < deadline) {
    const count = await assistantMessageCount(page);
    const text = await lastAssistantText(page);
    const stopVisible = await anyStopButtonVisible(page);

    if (count > beforeCount && text.trim()) {
      sawNewAssistant = true;
      if (text !== lastText) {
        lastText = text;
        lastChangedAt = Date.now();
      }

      const stableLongEnough = Date.now() - lastChangedAt >= config.BROWSER_RESPONSE_STABLE_MS;
      if (stableLongEnough && !stopVisible) return lastText.trim();
    }

    await delay(500);
  }

  if (sawNewAssistant && lastText.trim()) return lastText.trim();
  throw new Error('Timed out waiting for ChatGPT assistant response.');
}
