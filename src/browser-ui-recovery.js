import { isValidEnvelope, parseEnvelope } from './envelope.js';

export const DEFAULT_RETRY_SELECTORS = [
  '[data-testid="regenerate-thread-error-button"]',
  'button:has-text("Regenerate")',
  'button:has-text("Retry")',
  'button:has-text("Try again")'
];

export const DEFAULT_ALERT_SELECTORS = [
  '[role="alert"]',
  '[data-testid*="error"]',
  '[class*="error-banner"]'
];

const FATAL_PAGE_ERROR_RE = /Target page, context or browser has been closed|Execution context was destroyed|Page crashed|Session closed|Connection closed/i;

const BLOCK_RULES = [
  {
    re: /\bverify you are human\b|just a moment|cloudflare|turnstile|\bcaptcha\b|challenge-platform/i,
    code: 'browser_human_verification_required',
    status: 503
  },
  {
    re: /\b(?:you['’]?ve reached (?:our|your) limit|too many requests|usage cap|rate limit)\b/i,
    code: 'browser_rate_limited',
    status: 429
  },
  {
    re: /\b(?:sign in to continue|log in to continue|authentication required|session expired)\b/i,
    code: 'browser_auth_required',
    status: 502
  }
];

const TRANSIENT_UI_ERROR_PATTERNS = [
  /something went wrong/i,
  /there was an error generating a response/i,
  /error in body stream/i,
  /\bnetwork\s?error\b|failed to fetch|load failed|connection lost|err_internet_disconnected|err_network_changed|err_timed_out/i,
  /our systems are experiencing heavy load/i,
  /unable to load conversation|conversation not found|too many concurrent requests|temporary error|an error occurred/i,
  /unable to upload|failed to upload|error uploading/i
];

export function retryableBrowserError(message, code = 'browser_transient_error', extra = {}) {
  return Object.assign(new Error(message), {
    status: 502,
    code,
    retryableOnFreshPage: true,
    ...extra
  });
}

export function nonRetryableBrowserError(message, code = 'browser_error', status = 502) {
  return Object.assign(new Error(message), {
    status,
    code,
    retryableOnFreshPage: false
  });
}

export function isFatalPageError(error) {
  return Boolean(error && FATAL_PAGE_ERROR_RE.test(String(error.message ?? error)));
}

export function rethrowIfFatalPageError(error) {
  if (isFatalPageError(error)) {
    throw retryableBrowserError(`Browser page closed or crashed during request: ${error.message}`, 'browser_page_closed');
  }
}

function isPassthroughActionError(error) {
  if (!error) return false;
  if (error.name === 'AbortError') return true;
  if (typeof error.retryableOnFreshPage === 'boolean') return true;
  return error.status === 400 || error.status === 429;
}

export function wrapTransientActionError(error, fallbackMessage, code = 'browser_action_failed') {
  if (isPassthroughActionError(error)) return error;
  const suffix = error?.message ?? '';
  const full = suffix ? `${fallbackMessage} ${suffix}` : fallbackMessage;
  return retryableBrowserError(full, code, { cause: error });
}

export function classifyUiText(text) {
  const sample = String(text ?? '').trim();
  if (!sample) return null;

  for (const rule of BLOCK_RULES) {
    if (rule.re.test(sample)) {
      return { kind: 'block', status: rule.status, code: rule.code, message: sample.slice(0, 300) };
    }
  }
  for (const pattern of TRANSIENT_UI_ERROR_PATTERNS) {
    if (pattern.test(sample)) {
      return { kind: 'transient', code: 'browser_service_ui_error', message: sample.slice(0, 300) };
    }
  }
  return null;
}

async function readDomErrorSnapshot(page, { alertSelectors, userSelector, includeBody = false }) {
  const combinedSelector = alertSelectors.join(', ');
  return page.evaluate(({ selector, userSel, withBody }) => {
    const els = selector ? [...document.querySelectorAll(selector)] : [];
    const alerts = els
      .filter(el => !userSel || !el.closest(userSel))
      .map(el => (el.innerText || el.textContent || '').trim().slice(0, 400))
      .filter(Boolean);
    const offline = navigator.onLine === false || location.protocol === 'chrome-error:';
    const bodyText = withBody ? (document.body?.innerText || '').trim().slice(0, 1200) : '';
    return { alerts, offline, bodyText };
  }, { selector: combinedSelector, userSel: userSelector ?? '', withBody: includeBody }).catch((error) => {
    rethrowIfFatalPageError(error);
    return { alerts: [], offline: false, bodyText: '' };
  });
}

export async function findVisibleLocator(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) return locator;
  }
  return null;
}

function classifyCandidateTexts(candidates) {
  for (const text of candidates) {
    const found = classifyUiText(text);
    if (found) return found;
  }
  return null;
}

function shortErrorAssistantText(assistantText) {
  const trimmed = String(assistantText ?? '').trim();
  if (!trimmed || trimmed.length > 400) return '';
  return isValidEnvelope(parseEnvelope(trimmed)) ? '' : trimmed;
}

function classifyUiSources(snapshot, assistantText, retryVisible) {
  const shortAssistant = shortErrorAssistantText(assistantText);
  const candidates = shortAssistant ? [shortAssistant, ...snapshot.alerts] : [...snapshot.alerts];
  if (snapshot.bodyText) candidates.push(snapshot.bodyText);
  const found = classifyCandidateTexts(candidates);
  if (found) return found;
  if (snapshot.offline) {
    return { kind: 'transient', code: 'browser_network_offline', message: 'Browser reported offline or error page.' };
  }
  if (retryVisible) {
    return { kind: 'transient', code: 'browser_service_retry_prompted', message: 'Browser UI displayed a retry or regenerate control instead of a valid response.' };
  }
  return null;
}

export async function inspectPageErrorState(page, definition, assistantText = '') {
  const alertSelectors = definition.selectors?.alert ?? DEFAULT_ALERT_SELECTORS;
  const retrySelectors = definition.selectors?.retry ?? DEFAULT_RETRY_SELECTORS;
  const snapshot = await readDomErrorSnapshot(page, {
    alertSelectors,
    userSelector: definition.selectors?.user,
    includeBody: false
  });
  const retryLocator = await findVisibleLocator(page, retrySelectors);
  const issue = classifyUiSources(snapshot, assistantText, Boolean(retryLocator));
  if (!issue) return null;
  return { ...issue, retryLocator };
}

export async function inspectPageBlockOnMissingInput(page, definition) {
  const alertSelectors = definition.selectors?.alert ?? DEFAULT_ALERT_SELECTORS;
  const snapshot = await readDomErrorSnapshot(page, {
    alertSelectors,
    userSelector: definition.selectors?.user,
    includeBody: true
  });
  return classifyUiSources(snapshot, '', false);
}

export async function hasEmptyAssistantContainer(page, definition, beforeCount = 0) {
  const selectors = definition.selectors?.assistant ?? [];
  const emptyWidgetSelector = definition.emptyWidgetSelector ?? '';
  return page.evaluate(({ list, widgetSel, baseCount }) => {
    if (widgetSel) {
      const widgets = document.querySelectorAll(widgetSel);
      const lastWidget = widgets.length > 0 ? widgets[widgets.length - 1] : null;
      if (lastWidget && !(lastWidget.innerText || lastWidget.textContent || '').trim()) return true;
    }
    const isEmptyLast = (selector) => {
      const nodes = document.querySelectorAll(selector);
      const last = nodes.length > baseCount ? nodes[nodes.length - 1] : null;
      const text = (last?.innerText || last?.textContent || '').trim();
      return Boolean(last && (!text || /^(?:chatgpt\s+said:?|claude\s+said:?|you\s+said:?|latest\s+response)$/i.test(text)));
    };
    return list.some(isEmptyLast);
  }, { list: selectors, widgetSel: emptyWidgetSelector, baseCount: beforeCount }).catch((error) => {
    rethrowIfFatalPageError(error);
    return false;
  });
}

function summarizeToolEntry(tool) {
  const fn = tool?.function ?? tool;
  if (!fn?.name) return null;
  const params = fn.parameters ?? {};
  const entry = { name: fn.name, props: params.properties ? Object.keys(params.properties) : [] };
  if (Array.isArray(params.required)) entry.required = params.required;
  return entry;
}

export function extractAttachmentToolSummary(prompt) {
  const marker = 'Available tools from the current REST request:\n';
  const start = String(prompt ?? '').indexOf(marker);
  if (start < 0) return { hasTools: false, line: 'No tools are available for this turn (must return kind=final).' };
  const jsonStart = start + marker.length;
  const lineEnd = prompt.indexOf('\n', jsonStart);
  const rawJson = lineEnd < 0 ? prompt.slice(jsonStart) : prompt.slice(jsonStart, lineEnd);
  try {
    const tools = JSON.parse(rawJson);
    const summary = Array.isArray(tools) ? tools.map(summarizeToolEntry).filter(Boolean) : [];
    return {
      hasTools: summary.length > 0,
      line: `Tools available in this request (full schemas in attachment): ${JSON.stringify(summary).slice(0, 2800)}`
    };
  } catch {
    return { hasTools: true, line: 'Check the attachment for Available tools.' };
  }
}

export function buildAttachmentNote(prompt, name) {
  const tail = String(prompt ?? '').slice(-4000);
  const toolSummary = extractAttachmentToolSummary(prompt);
  return [
    `The complete bridge request is attached as ${name}. Read the attached file for full instructions, tool schemas, and conversation history.`,
    'Return ONLY one raw JSON object (no markdown fences): {"kind":"final","content":"..."} OR {"kind":"tool_calls","tool_calls":[{"id":"call_unique","name":"<tool_name>","arguments":{}}]}.',
    toolSummary.hasTools
      ? 'IMPORTANT: You are acting behind a local proxy. You do NOT execute tools yourself; emit {"kind":"tool_calls",...} with an allowed tool below and the local harness will execute it and return the output. Never reply saying you cannot execute local tools.'
      : '',
    toolSummary.line,
    '',
    '--- Request excerpt ---',
    tail,
    '--- End excerpt ---'
  ].filter(Boolean).join('\n');
}

export function buildJsonRepairPrompt({ raw, reason, attempt, maxRepairs, toolSummary }) {
  return [
    `Your previous response was not a valid Browser LLM Bridge JSON envelope or failed tool validation. Repair attempt ${attempt} of ${maxRepairs}.`,
    '',
    `Validation error: ${reason}`,
    toolSummary?.line ?? '',
    toolSummary?.hasTools
      ? 'Remember: do not say you cannot execute local tools. Emit {"kind":"tool_calls",...} with one of the allowed tools above so the local harness executes it and returns the result.'
      : '',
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
  ].filter(Boolean).join('\n');
}
