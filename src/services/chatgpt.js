import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../config.js';
import { getBrowser, isChromeCdpAvailable } from '../chrome.js';
import { isValidEnvelope, parseEnvelope } from '../envelope.js';

export const service = {
  id: 'chatgpt',
  displayName: 'ChatGPT Web',
  family: 'chatgpt-browser',
  backend: 'chatgpt-browser-cdp',
  ownedBy: 'local-chatgpt-browser',
  defaultBaseUrl: 'https://chatgpt.com',
  defaultModelId: 'browser-llm-bridge',
  supportsAnonymous: true,
  profileRootName: 'browser-llm-bridge',
  notes: 'Initial and currently only implemented browser service adapter. Supports logged-in and anonymous ChatGPT web sessions when the site allows anonymous access.'
};

function getServiceBaseUrl() {
  return service.defaultBaseUrl;
}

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
  return {
    cdp_available: await isChromeCdpAvailable(),
    conversation_mode: 'per_request',
    close_tab_after_response: config.BROWSER_CLOSE_TAB_AFTER_RESPONSE,
    supports_anonymous: service.supportsAnonymous
  };
}

export async function resetSession() {
  return { ok: true, mode: 'per_request' };
}

export async function sendPrompt(prompt) {
  const page = await createChatPage();
  try {
    return await sendPromptOnPage(page, prompt);
  } finally {
    if (config.BROWSER_CLOSE_TAB_AFTER_RESPONSE) {
      await page.close().catch(() => {});
    }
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
  await waitForPromptInput(page);
  return page;
}

async function waitForPromptInput(page) {
  const deadline = Date.now() + config.BROWSER_ACTION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const selector of promptSelectors) {
      const locator = page.locator(selector).last();
      if (await locator.isVisible().catch(() => false)) return locator;
    }
    await delay(500);
  }

  throw new Error('Could not find ChatGPT prompt input. The site may have changed, anonymous access may be unavailable, or the dedicated profile may need a manual login.');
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

function initialWaitState() {
  return {
    lastText: '',
    lastChangedAt: Date.now(),
    sawNewAssistant: false
  };
}

async function readAssistantPoll(page, beforeCount) {
  const count = await assistantMessageCount(page);
  return {
    hasNewText: count > beforeCount,
    text: await lastAssistantText(page),
    stopVisible: await anyStopButtonVisible(page)
  };
}

function updateWaitState(state, poll) {
  if (!poll.hasNewText || !poll.text.trim()) return state;
  if (poll.text === state.lastText) return { ...state, sawNewAssistant: true };
  return {
    lastText: poll.text,
    lastChangedAt: Date.now(),
    sawNewAssistant: true
  };
}

function responseIsReady(state, poll) {
  const stableMs = Date.now() - state.lastChangedAt;
  return state.sawNewAssistant
    && state.lastText.trim()
    && stableMs >= config.BROWSER_RESPONSE_STABLE_MS
    && !poll.stopVisible;
}

async function waitForAssistantResponse(page, beforeCount) {
  const deadline = Date.now() + config.BROWSER_MAX_RESPONSE_WAIT_MS;
  let state = initialWaitState();

  while (Date.now() < deadline) {
    const poll = await readAssistantPoll(page, beforeCount);
    state = updateWaitState(state, poll);

    if (responseIsReady(state, poll)) return state.lastText.trim();
    await delay(500);
  }

  if (state.sawNewAssistant && state.lastText.trim()) return state.lastText.trim();
  throw new Error('Timed out waiting for ChatGPT assistant response.');
}
