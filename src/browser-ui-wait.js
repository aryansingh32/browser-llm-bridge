import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { isValidEnvelope, parseEnvelope } from './envelope.js';
import {
  findVisibleLocator,
  hasEmptyAssistantContainer,
  inspectPageBlockOnMissingInput,
  inspectPageErrorState,
  nonRetryableBrowserError,
  rethrowIfFatalPageError,
  retryableBrowserError
} from './browser-ui-recovery.js';

export function throwBlockedOrNotFound(issue, fallbackMessage) {
  if (issue?.kind === 'block') {
    throw nonRetryableBrowserError(`${fallbackMessage} (${issue.message})`, issue.code, issue.status);
  }
  if (issue?.kind === 'transient') {
    throw retryableBrowserError(`${fallbackMessage} (${issue.message})`, issue.code);
  }
  throw retryableBrowserError(fallbackMessage, 'browser_input_not_found');
}

export async function firstVisibleLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).last();
    if (await locator.isVisible().catch(() => false)) return locator;
  }
  return undefined;
}

async function pollPromptOnce(definition, page) {
  const locator = await firstVisibleLocator(page, definition.selectors.prompt);
  if (locator) return locator;
  const issue = await inspectPageBlockOnMissingInput(page, definition);
  if (issue) throwBlockedOrNotFound(issue, definition.inputNotFoundMessage);
  return null;
}

function promptTiming(options) {
  const timeouts = options?.timeouts ?? {};
  return {
    actionTimeout: timeouts.actionMs ?? config.BROWSER_ACTION_TIMEOUT_MS,
    pollMs: timeouts.pollIntervalMs ?? 500
  };
}

function canKeepPollingPrompt(page, signal, deadline) {
  return !page.isClosed() && !signal?.aborted && Date.now() < deadline;
}

export async function waitForPromptInput(definition, page, options = {}) {
  const { actionTimeout, pollMs } = promptTiming(options);
  const deadline = Date.now() + actionTimeout;
  while (canKeepPollingPrompt(page, options.signal, deadline)) {
    const locator = await pollPromptOnce(definition, page);
    if (locator) return locator;
    await delay(pollMs);
  }
  options.signal?.throwIfAborted();
  throw retryableBrowserError(definition.inputNotFoundMessage, 'browser_input_not_found');
}

export async function readAssistantMessage(page, selectors) {
  return page.evaluate((localSelectors) => {
    for (const selector of localSelectors) {
      const nodes = document.querySelectorAll(selector);
      const last = nodes[nodes.length - 1];
      const text = last ? (last.innerText || last.textContent || '') : '';
      if (last && text.trim()) return { count: nodes.length, text };
    }
    return { count: 0, text: '' };
  }, selectors).catch((error) => {
    rethrowIfFatalPageError(error);
    return { count: 0, text: '' };
  });
}

function initialWaitState() {
  return {
    lastText: '',
    lastChangedAt: Date.now(),
    sawNewAssistant: false,
    wasStopVisible: false,
    emptySince: 0,
    noActivitySince: 0,
    inPageErrorRetries: 0
  };
}

function resolvedWaitTimers(timeouts = {}) {
  return {
    maxWaitMs: timeouts.maxWaitMs ?? config.BROWSER_MAX_RESPONSE_WAIT_MS,
    stableMs: timeouts.stableMs ?? config.BROWSER_RESPONSE_STABLE_MS,
    noResponseMs: timeouts.noResponseMs ?? config.BROWSER_NO_RESPONSE_TIMEOUT_MS,
    emptyResponseMs: timeouts.emptyResponseMs ?? config.BROWSER_EMPTY_RESPONSE_TIMEOUT_MS,
    streamStallMs: timeouts.streamStallMs ?? config.BROWSER_STREAM_STALL_MS,
    pollIntervalMs: timeouts.pollIntervalMs ?? 500
  };
}

const PLACEHOLDER_LABEL_RE = /^(?:chatgpt\s+said:?|claude\s+said:?|you\s+said:?|latest\s+response|thinking\.{0,3}|analyzing\.{0,3}|thought\s+for\s+[\w\s]+)$/i;

export function isPlaceholderAssistantText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return true;
  return trimmed.length <= 80 && PLACEHOLDER_LABEL_RE.test(trimmed);
}

async function readAssistantPoll(ctx) {
  const { count, text } = await readAssistantMessage(ctx.page, ctx.definition.selectors.assistant);
  const trimmed = String(text ?? '').trim();
  const isPlaceholder = isPlaceholderAssistantText(trimmed);
  const hasNewText = count > ctx.beforeCount && Boolean(trimmed) && !isPlaceholder;
  const stopVisible = Boolean(await findVisibleLocator(ctx.page, ctx.definition.selectors.stop));
  return { hasNewText, text, stopVisible, isThinkingPlaceholder: count > ctx.beforeCount && isPlaceholder && /\b(?:thinking|analyzing)\b/i.test(trimmed) };
}

function updateWaitState(state, poll) {
  const now = Date.now();
  if (poll.hasNewText && poll.text !== state.lastText) {
    return {
      ...state,
      lastText: poll.text,
      lastChangedAt: now,
      sawNewAssistant: true,
      wasStopVisible: poll.stopVisible,
      emptySince: 0,
      noActivitySince: 0
    };
  }
  const startedGenerating = !state.wasStopVisible && poll.stopVisible;
  return {
    ...state,
    lastChangedAt: startedGenerating ? now : state.lastChangedAt,
    sawNewAssistant: state.sawNewAssistant || poll.hasNewText,
    wasStopVisible: poll.stopVisible
  };
}

function responseIsReady(state, poll, timers) {
  const stableMs = Date.now() - state.lastChangedAt;
  return Boolean(
    state.sawNewAssistant
    && poll.hasNewText
    && state.lastText.trim()
    && stableMs >= timers.stableMs
    && !poll.stopVisible
  );
}

function salvageCompleteEnvelope(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  return isValidEnvelope(parseEnvelope(trimmed)) ? trimmed : null;
}

function throwUiIssueError(ctx, issue) {
  if (issue.kind === 'block') {
    throw nonRetryableBrowserError(`${ctx.definition.responseTimeoutMessage} (${issue.message})`, issue.code, issue.status);
  }
  throw retryableBrowserError(`${ctx.definition.service.displayName} displayed a transient error: ${issue.message}`, issue.code);
}

function canRetryUiInPage(issue, poll, state) {
  if (issue.kind === 'block' || poll.stopVisible) return false;
  return Boolean(issue.retryLocator) && state.inPageErrorRetries < 1;
}

async function handleUiErrorState(ctx, state, poll) {
  const issue = await inspectPageErrorState(ctx.page, ctx.definition, poll.hasNewText ? poll.text : '');
  if (!issue) return null;
  if (!canRetryUiInPage(issue, poll, state)) throwUiIssueError(ctx, issue);
  await issue.retryLocator.click().catch(() => {});
  if (ctx.metrics) ctx.metrics.ui_error_recoveries = (ctx.metrics.ui_error_recoveries ?? 0) + 1;
  return { ...initialWaitState(), inPageErrorRetries: state.inPageErrorRetries + 1 };
}

function checkStreamStall(ctx, state, poll) {
  const active = poll.stopVisible || state.sawNewAssistant;
  if (!active || Date.now() - state.lastChangedAt < ctx.timers.streamStallMs) return null;
  const salvaged = salvageCompleteEnvelope(state.lastText);
  if (salvaged) return salvaged;
  throw retryableBrowserError(`${ctx.definition.service.displayName} response stream stalled with no progress.`, 'browser_stream_stalled');
}

function checkElapsedThreshold(since, limitMs, message, code) {
  const started = since || Date.now();
  if (Date.now() - started >= limitMs) throw retryableBrowserError(message, code);
  return started;
}

async function updateStallAndEmptyTimers(ctx, state, poll) {
  const salvaged = checkStreamStall(ctx, state, poll);
  if (salvaged) return { salvaged };
  if (poll.hasNewText || poll.stopVisible || poll.isThinkingPlaceholder) return { emptySince: 0, noActivitySince: 0 };

  const hasEmpty = await hasEmptyAssistantContainer(ctx.page, ctx.definition, ctx.beforeCount);
  const name = ctx.definition.service.displayName;
  if (hasEmpty) {
    const emptySince = checkElapsedThreshold(state.emptySince, ctx.timers.emptyResponseMs, `${name} rendered an empty response container.`, 'browser_empty_response');
    return { emptySince, noActivitySince: 0 };
  }
  const noActivitySince = checkElapsedThreshold(state.noActivitySince, ctx.timers.noResponseMs, `${name} gave no response within ${ctx.timers.noResponseMs}ms.`, 'browser_no_response');
  return { emptySince: 0, noActivitySince };
}

function attachPageCrashMonitor(page) {
  let crashed = false;
  const onCrash = () => { crashed = true; };
  page.once?.('crash', onCrash);
  return { didCrash: () => crashed, detach: () => page.off?.('crash', onCrash) };
}

async function stepAssistantWait(ctx, prevState) {
  const poll = await readAssistantPoll(ctx);
  const retriedState = await handleUiErrorState(ctx, prevState, poll);
  if (retriedState) return { state: retriedState };

  const state = updateWaitState(prevState, poll);
  if (responseIsReady(state, poll, ctx.timers)) return { text: state.lastText.trim() };

  const next = await updateStallAndEmptyTimers(ctx, state, poll);
  if (next.salvaged) return { text: next.salvaged };
  return { state: { ...state, ...next } };
}

function isWaitActive(page, signal, deadline, crashMonitor) {
  if (crashMonitor.didCrash()) throw retryableBrowserError('Browser page crashed during response generation.', 'browser_page_crashed');
  return !page.isClosed() && !signal?.aborted && Date.now() < deadline;
}

export async function waitForAssistantResponse(definition, page, beforeCount, options = {}) {
  const timers = resolvedWaitTimers(options.timeouts);
  const deadline = Date.now() + timers.maxWaitMs;
  const crashMonitor = attachPageCrashMonitor(page);
  const ctx = { definition, page, beforeCount, timers, metrics: options.metrics };
  let state = initialWaitState();

  try {
    while (isWaitActive(page, options.signal, deadline, crashMonitor)) {
      const step = await stepAssistantWait(ctx, state);
      if (step.text !== undefined) return step.text;
      state = step.state;
      await delay(timers.pollIntervalMs);
    }
  } finally {
    crashMonitor.detach();
  }

  options.signal?.throwIfAborted();
  if (page.isClosed()) throw retryableBrowserError('Browser page closed before response completed.', 'browser_page_closed');
  throw retryableBrowserError(definition.responseTimeoutMessage, 'browser_response_timeout', { status: 504 });
}
