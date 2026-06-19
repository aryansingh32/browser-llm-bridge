import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { getBrowser, isChromeCdpAvailable } from './chrome.js';
import { isValidEnvelope, parseEnvelope } from './envelope.js';

const defaultMaxRepairAttempts = 2;
const browserRequestQueue = [];
let activeBrowserRequests = 0;

export function createBrowserUiServiceAdapter(definition) {
  return {
    health: () => health(definition),
    resetSession,
    sendPrompt: (prompt) => sendPrompt(definition, prompt)
  };
}

async function health(definition) {
  return {
    cdp_available: await isChromeCdpAvailable(),
    conversation_mode: 'per_request',
    close_tab_after_response: config.BROWSER_CLOSE_TAB_AFTER_RESPONSE,
    browser_request_concurrency: browserRequestConcurrencyStatus(),
    supports_anonymous: Boolean(definition.service.supportsAnonymous)
  };
}

async function resetSession() {
  return { ok: true, mode: 'per_request' };
}

async function sendPrompt(definition, prompt) {
  return await withBrowserRequestSlot(() => sendPromptWithBrowserSlot(definition, prompt));
}

async function sendPromptWithBrowserSlot(definition, prompt) {
  const page = await createChatPage(definition);
  try {
    return await sendPromptOnPage(definition, page, prompt);
  } finally {
    await closePageIfNeeded(page);
  }
}

async function withBrowserRequestSlot(operation) {
  const release = await acquireBrowserRequestSlot();
  try {
    return await operation();
  } finally {
    release();
  }
}

function browserRequestConcurrencyStatus() {
  return {
    max: config.BROWSER_MAX_CONCURRENCY,
    active: activeBrowserRequests,
    queued: browserRequestQueue.length
  };
}

function acquireBrowserRequestSlot() {
  if (activeBrowserRequests < config.BROWSER_MAX_CONCURRENCY) {
    activeBrowserRequests += 1;
    return Promise.resolve(createBrowserRequestRelease());
  }

  return new Promise((resolve) => {
    browserRequestQueue.push(() => {
      activeBrowserRequests += 1;
      resolve(createBrowserRequestRelease());
    });
  });
}

function createBrowserRequestRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseBrowserRequestSlot();
  };
}

function releaseBrowserRequestSlot() {
  activeBrowserRequests = Math.max(0, activeBrowserRequests - 1);
  const next = browserRequestQueue.shift();
  if (!next) return;
  next();
}

async function closePageIfNeeded(page) {
  if (!config.BROWSER_CLOSE_TAB_AFTER_RESPONSE) return;
  await page.close().catch(() => {});
}

async function sendPromptOnPage(definition, page, prompt) {
  const beforeCount = await messageCount(page, definition.selectors.assistant);
  await fillAndSendPrompt(definition, page, prompt);
  const raw = await waitForAssistantResponse(definition, page, beforeCount);
  return await parseOrRepairEnvelope(definition, page, raw);
}

async function parseOrRepairEnvelope(definition, page, raw) {
  let currentRaw = raw;
  let envelope = parseEnvelope(currentRaw);

  for (let attempt = 1; shouldRepair(envelope, attempt); attempt += 1) {
    currentRaw = await requestJsonRepair(definition, page, { raw: currentRaw, envelope, attempt });
    envelope = parseEnvelope(currentRaw);
  }

  assertValidEnvelope(envelope, currentRaw);
  return envelope;
}

function shouldRepair(envelope, attempt) {
  return attempt <= defaultMaxRepairAttempts && !isValidEnvelope(envelope);
}

function assertValidEnvelope(envelope, raw) {
  if (isValidEnvelope(envelope)) return;
  const error = new Error(`Browser service did not return a valid JSON envelope after ${defaultMaxRepairAttempts} repair attempt(s). Last parse error: ${envelope.parse_error ?? 'invalid envelope shape'}`);
  error.status = 502;
  error.code = 'invalid_browser_json_envelope';
  error.raw_response = raw;
  throw error;
}

async function requestJsonRepair(definition, page, repair) {
  const repairPrompt = buildJsonRepairPrompt(repair.raw, repair.envelope, repair.attempt);
  const beforeCount = await messageCount(page, definition.selectors.assistant);
  await fillAndSendPrompt(definition, page, repairPrompt);
  return await waitForAssistantResponse(definition, page, beforeCount);
}

function buildJsonRepairPrompt(raw, envelope, attempt) {
  return [
    `Your previous response was not a valid Browser LLM Bridge JSON envelope. Repair attempt ${attempt} of ${defaultMaxRepairAttempts}.`,
    '',
    `Validation error: ${envelope?.parse_error ?? 'invalid envelope shape'}`,
    '',
    'Previous response:',
    String(raw ?? '').slice(0, 12000),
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

async function createChatPage(definition) {
  const browser = await getBrowser({ startUrl: definition.service.defaultBaseUrl });
  const context = browser.contexts()[0] ?? await browser.newContext();
  const page = await context.newPage();
  configurePage(page);
  await page.goto(definition.service.defaultBaseUrl, { waitUntil: 'domcontentloaded' });
  await waitForPromptInput(definition, page);
  return page;
}

function configurePage(page) {
  page.setDefaultTimeout(config.BROWSER_ACTION_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(config.BROWSER_ACTION_TIMEOUT_MS);
}

async function waitForPromptInput(definition, page) {
  const input = await waitForVisibleLocator(page, definition.selectors.prompt);
  if (input) return input;
  throw new Error(definition.inputNotFoundMessage);
}

async function waitForVisibleLocator(page, selectors) {
  const deadline = Date.now() + config.BROWSER_ACTION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const locator = await firstVisibleLocator(page, selectors);
    if (locator) return locator;
    await delay(500);
  }
  return undefined;
}

async function firstVisibleLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).last();
    if (await locator.isVisible().catch(() => false)) return locator;
  }
  return undefined;
}

async function fillAndSendPrompt(definition, page, prompt) {
  const input = await waitForPromptInput(definition, page);
  await input.click({ timeout: config.BROWSER_ACTION_TIMEOUT_MS });
  await fillPromptText(page, input, prompt);
  await clickSendOrPressEnter(page, definition.selectors.send);
}

async function fillPromptText(page, input, prompt) {
  await input.fill(prompt).catch(async () => {
    await clearActiveInput(page);
    await page.keyboard.insertText(prompt);
  });
}

async function clearActiveInput(page) {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
}

async function clickSendOrPressEnter(page, selectors) {
  const button = await firstVisibleLocator(page, selectors);
  if (button) {
    await button.click().catch(async () => page.keyboard.press('Enter'));
    return;
  }
  await page.keyboard.press('Enter');
}

async function messageCount(page, selectors) {
  return page.evaluate((localSelectors) => {
    for (const selector of localSelectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (nodes.length > 0) return nodes.length;
    }
    return 0;
  }, selectors).catch(() => 0);
}

async function lastMessageText(page, selectors) {
  return page.evaluate((localSelectors) => {
    for (const selector of localSelectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (nodes.length > 0) return nodes.at(-1).innerText || nodes.at(-1).textContent || '';
    }
    return '';
  }, selectors).catch(() => '');
}

async function anyStopButtonVisible(page, selectors) {
  for (const selector of selectors) {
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

async function readAssistantPoll(definition, page, beforeCount) {
  const count = await messageCount(page, definition.selectors.assistant);
  return {
    hasNewText: count > beforeCount,
    text: await lastMessageText(page, definition.selectors.assistant),
    stopVisible: await anyStopButtonVisible(page, definition.selectors.stop)
  };
}

function updateWaitState(state, poll) {
  if (!poll.hasNewText || !poll.text.trim()) return state;
  if (poll.text === state.lastText) return { ...state, sawNewAssistant: true };
  return changedWaitState(poll.text);
}

function changedWaitState(text) {
  return {
    lastText: text,
    lastChangedAt: Date.now(),
    sawNewAssistant: true
  };
}

function responseIsReady(state, poll) {
  const stableMs = Date.now() - state.lastChangedAt;
  return Boolean(state.sawNewAssistant
    && state.lastText.trim()
    && stableMs >= config.BROWSER_RESPONSE_STABLE_MS
    && !poll.stopVisible);
}

async function waitForAssistantResponse(definition, page, beforeCount) {
  const deadline = Date.now() + config.BROWSER_MAX_RESPONSE_WAIT_MS;
  let state = initialWaitState();

  while (Date.now() < deadline) {
    const poll = await readAssistantPoll(definition, page, beforeCount);
    state = updateWaitState(state, poll);

    if (responseIsReady(state, poll)) return state.lastText.trim();
    await delay(500);
  }

  if (state.sawNewAssistant && state.lastText.trim()) return state.lastText.trim();
  throw new Error(definition.responseTimeoutMessage);
}
