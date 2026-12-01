import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { getBrowser, isChromeCdpAvailable } from './chrome.js';
import { isValidEnvelope, parseEnvelope } from './envelope.js';
import {
  buildAttachmentNote,
  buildJsonRepairPrompt,
  extractAttachmentToolSummary,
  inspectPageBlockOnMissingInput,
  inspectPageErrorState,
  nonRetryableBrowserError,
  retryableBrowserError,
  wrapTransientActionError
} from './browser-ui-recovery.js';
import {
  firstVisibleLocator,
  readAssistantMessage,
  throwBlockedOrNotFound,
  waitForAssistantResponse,
  waitForPromptInput
} from './browser-ui-wait.js';

const browserRequestQueue = [];
let activeBrowserRequests = 0;
let attachmentSeq = 0;

export function createBrowserUiServiceAdapter(definition) {
  return {
    health: () => health(definition),
    resetSession,
    sendPrompt: (prompt, options) => sendPrompt(definition, prompt, options)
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

async function sendPrompt(definition, prompt, options = {}) {
  const { signal, metrics } = options;
  const queuedAt = performance.now();
  return withBrowserRequestSlot(() => {
    if (metrics) metrics.browser_queue_ms = Math.round(performance.now() - queuedAt);
    return sendPromptWithBrowserSlot(definition, prompt, options);
  }, signal);
}

function shouldRetryOnFreshPage(attempt, error, signal) {
  return attempt === 0 && Boolean(error?.retryableOnFreshPage) && !signal?.aborted;
}

function recordFreshPageRetry(metrics, error) {
  if (!metrics) return;
  metrics.fresh_page_retries = (metrics.fresh_page_retries ?? 0) + 1;
  metrics.retry_reasons = [...(metrics.retry_reasons ?? []), error?.code ?? error?.message ?? 'retryable_error'];
}

async function sendPromptWithBrowserSlot(definition, prompt, options) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await runSingleBrowserPage(definition, prompt, options);
    } catch (error) {
      if (!shouldRetryOnFreshPage(attempt, error, options?.signal)) throw error;
      recordFreshPageRetry(options?.metrics, error);
    }
  }
  return undefined;
}

async function navigateToServicePage(definition, page, options) {
  try {
    await page.goto(definition.service.defaultBaseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState?.('load').catch(() => {});
  } catch (error) {
    options?.signal?.throwIfAborted();
    const blocked = await inspectPageBlockOnMissingInput(page, definition);
    if (blocked?.kind === 'block') {
      throw nonRetryableBrowserError(blocked.message, blocked.code, blocked.status);
    }
    throw wrapTransientActionError(error, `Failed navigating to ${definition.service.displayName}:`, 'browser_navigation_failed');
  }
}

async function runSingleBrowserPage(definition, prompt, options) {
  const { signal, createPage } = options;
  const page = await (createPage ?? createChatPage)(definition);
  const abort = () => void page.close().catch(() => {});
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    await navigateToServicePage(definition, page, options);
    return await sendPromptOnPage(definition, page, prompt, options);
  } finally {
    signal?.removeEventListener('abort', abort);
    if (signal?.aborted) await page.close().catch(() => {});
    else await closePageIfNeeded(page);
  }
}

async function withBrowserRequestSlot(operation, signal) {
  const release = await acquireBrowserRequestSlot(signal);
  try {
    signal?.throwIfAborted();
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

function acquireBrowserRequestSlot(signal) {
  signal?.throwIfAborted();
  if (activeBrowserRequests < config.BROWSER_MAX_CONCURRENCY) {
    activeBrowserRequests += 1;
    return Promise.resolve(createBrowserRequestRelease());
  }

  return new Promise((resolve, reject) => {
    function start() {
      signal?.removeEventListener('abort', abort);
      activeBrowserRequests += 1;
      resolve(createBrowserRequestRelease());
    }
    function abort() {
      const index = browserRequestQueue.indexOf(start);
      if (index >= 0) browserRequestQueue.splice(index, 1);
      reject(signal.reason);
    }
    browserRequestQueue.push(start);
    signal?.addEventListener('abort', abort, { once: true });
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

async function submitPromptToPage(definition, page, prompt, options) {
  try {
    if (definition.promptAttachment && prompt.length > config.BROWSER_PROMPT_ATTACHMENT_THRESHOLD) {
      await sendPromptAttachment(definition, page, prompt, options);
    } else {
      await fillAndSendPrompt(definition, page, prompt);
    }
  } catch (error) {
    throw wrapTransientActionError(error, `Failed submitting prompt to ${definition.service.displayName}:`, 'browser_submit_failed');
  }
}

async function sendPromptOnPage(definition, page, prompt, options) {
  await waitForPromptInput(definition, page, options);
  const { count: beforeCount } = await readAssistantMessage(page, definition.selectors.assistant);
  const toolSummary = extractAttachmentToolSummary(prompt);
  await submitPromptToPage(definition, page, prompt, options);
  const raw = await waitForAssistantResponse(definition, page, beforeCount, options);
  return await parseOrRepairEnvelope(definition, page, raw, { ...options, toolSummary });
}

function checkSemanticValidity(envelope, validateEnvelope) {
  if (!isValidEnvelope(envelope) || !validateEnvelope) return null;
  try {
    validateEnvelope(envelope);
    return null;
  } catch (error) {
    if (error.status === 400) throw error;
    return error;
  }
}

function recordRepairMetric(metrics, attempt, reason) {
  if (!metrics) return;
  metrics.repair_count = attempt;
  metrics.repair_reasons = [...(metrics.repair_reasons ?? []), reason];
}

function repairReason(envelope, semanticError) {
  return semanticError?.message ?? envelope.parse_error ?? 'invalid envelope shape';
}

function needsRepair(envelope, semanticError) {
  return !isValidEnvelope(envelope) || Boolean(semanticError);
}

export async function runEnvelopeRepairLoop({ raw, maxRepairs = config.BRIDGE_MAX_REPAIR_ATTEMPTS, validateEnvelope, requestRepair, metrics }) {
  const started = performance.now();
  let currentRaw = raw;
  let envelope = parseEnvelope(currentRaw);
  let semanticError = checkSemanticValidity(envelope, validateEnvelope);

  for (let attempt = 1; attempt <= maxRepairs && needsRepair(envelope, semanticError); attempt += 1) {
    const reason = repairReason(envelope, semanticError);
    recordRepairMetric(metrics, attempt, reason);
    currentRaw = await requestRepair({ raw: currentRaw, reason, attempt, maxRepairs });
    envelope = parseEnvelope(currentRaw);
    semanticError = checkSemanticValidity(envelope, validateEnvelope);
  }

  if (metrics) metrics.envelope_validation_and_repair_ms = Math.round(performance.now() - started);
  assertValidEnvelope(envelope, currentRaw, maxRepairs);
  if (semanticError) throw semanticError;
  return envelope;
}

async function parseOrRepairEnvelope(definition, page, raw, options = {}) {
  const { metrics, validateEnvelope, toolSummary } = options;
  return runEnvelopeRepairLoop({
    raw,
    validateEnvelope,
    metrics,
    requestRepair: repair => requestJsonRepair(definition, page, { ...repair, toolSummary }, options)
  });
}

function assertValidEnvelope(envelope, raw, maxRepairs) {
  if (isValidEnvelope(envelope)) return;
  const error = new Error(`Browser service did not return a valid JSON envelope after ${maxRepairs} repair attempt(s). Last parse error: ${envelope.parse_error ?? 'invalid envelope shape'}`);
  error.status = 502;
  error.code = 'invalid_browser_json_envelope';
  error.raw_response = raw;
  throw error;
}

async function requestJsonRepair(definition, page, repair, options) {
  const repairPrompt = buildJsonRepairPrompt(repair);
  const { count: beforeCount } = await readAssistantMessage(page, definition.selectors.assistant);
  await fillAndSendPrompt(definition, page, repairPrompt);
  return await waitForAssistantResponse(definition, page, beforeCount, options);
}

async function createChatPage(definition) {
  const browser = await getBrowser({ startUrl: definition.service.defaultBaseUrl });
  const context = browser.contexts()[0] ?? await browser.newContext();
  const page = await context.newPage();
  configurePage(page);
  return page;
}

function configurePage(page) {
  page.setDefaultTimeout(config.BROWSER_ACTION_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(config.BROWSER_ACTION_TIMEOUT_MS);
}

async function fillAndSendPrompt(definition, page, prompt) {
  const input = await waitForPromptInput(definition, page);
  await fillPromptText(page, input, prompt);
  await clickSendOrPressEnter(page, definition.selectors.send);
}

async function waitForAttachmentChip(page, stem, timeout) {
  const chipPattern = new RegExp(`${stem}.*\\.txt`, 'i');
  await page.getByText(chipPattern).first().waitFor({ state: 'visible', timeout });
}

async function uploadAttachmentWithHydrationRetry(definition, page, file, options) {
  const { fileInput } = definition.promptAttachment;
  const maxChipMs = Math.min(options?.timeouts?.actionMs ?? config.BROWSER_ACTION_TIMEOUT_MS, 25000);
  const firstWaitMs = Math.min(maxChipMs, 4000);
  const inputLocator = page.locator(fileInput).first();
  await inputLocator.setInputFiles(file);
  const appeared = await waitForAttachmentChip(page, file.stem, firstWaitMs).then(() => true, () => false);
  if (appeared) return;
  const uiError = await inspectPageErrorState(page, definition);
  if (uiError) throwBlockedOrNotFound(uiError, `Could not send attachment through ${definition.service.displayName}.`);
  await inputLocator.setInputFiles(file);
  await waitForAttachmentChip(page, file.stem, maxChipMs);
}

async function sendPromptAttachment(definition, page, prompt, options = {}) {
  attachmentSeq += 1;
  const stem = 'browser-llm-bridge-prompt';
  const name = `${stem}-${Date.now()}-${attachmentSeq}.txt`;
  const { send } = definition.promptAttachment;
  const input = await waitForPromptInput(definition, page, options);
  try {
    await uploadAttachmentWithHydrationRetry(definition, page, { name, stem, mimeType: 'text/plain', buffer: Buffer.from(prompt) }, options);
    await fillPromptText(page, input, buildAttachmentNote(prompt, name));
    await clickAttachmentSend(page, send, input);
  } catch (cause) {
    const uiError = await inspectPageErrorState(page, definition);
    if (uiError) throwBlockedOrNotFound(uiError, `Could not send attachment through ${definition.service.displayName}.`);
    throw retryableBrowserError(
      `Could not send the prompt as a text attachment through ${definition.service.displayName}. Check that file uploads are available in the dedicated browser profile.`,
      'browser_attachment_failed',
      { cause }
    );
  }
}

async function clickAttachmentSend(page, sendSelector, input) {
  const sendLocator = page.locator(sendSelector).first();
  await sendLocator.click({ timeout: 10000 }).catch(async () => {
    await input?.focus().catch(() => {});
    await page.keyboard.press('Enter').catch(() => {});
  });
  await delay(300);
  if (await sendLocator.isVisible().catch(() => false)) {
    const stillEnabled = await sendLocator.isEnabled().catch(() => false);
    if (stillEnabled) {
      await sendLocator.click({ timeout: 5000 }).catch(() => {});
    }
  }
}

async function fillPromptText(page, input, prompt) {
  await input.fill(prompt).catch(async () => {
    await input.focus();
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
