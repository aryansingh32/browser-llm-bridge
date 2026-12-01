import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createBrowserUiServiceAdapter } from '../src/browser-ui-service.js';
import { buildAttachmentNote, extractAttachmentToolSummary } from '../src/browser-ui-recovery.js';
import { parseEnvelope } from '../src/envelope.js';
import { validateRequestTools } from '../src/tools.js';

const CHATGPT_DEFINITION = {
  service: {
    id: 'chatgpt',
    displayName: 'ChatGPT Web',
    defaultBaseUrl: 'https://chatgpt.com',
    defaultModelId: 'browser-llm-bridge',
    supportsAnonymous: true
  },
  emptyWidgetSelector: '[data-dil-response]',
  promptAttachment: {
    fileInput: 'input[type="file"]:not([accept]), input[type="file"][accept=""]',
    send: 'button[data-testid="send-button"]:enabled, button[aria-label="Send"]:enabled'
  },
  selectors: {
    user: '[data-message-author-role="user"]',
    assistant: [
      '[data-chatgpt-assistant-response] [data-response-body]',
      '[data-chatgpt-assistant-response]',
      '[data-message-author-role="assistant"]',
      'main article'
    ],
    prompt: ['div[contenteditable="true"][data-testid="prompt-textarea"]', 'textarea[data-testid="prompt-textarea"]'],
    send: ['[data-testid="send-button"]', 'button[aria-label*="Send"]'],
    stop: ['[data-testid="stop-button"]', 'button[aria-label*="Stop"]']
  },
  inputNotFoundMessage: 'Could not find ChatGPT prompt input.',
  responseTimeoutMessage: 'Timed out waiting for ChatGPT assistant response.'
};

const FAST_TIMEOUTS = {
  actionMs: 400,
  maxWaitMs: 1200,
  stableMs: 35,
  noResponseMs: 110,
  emptyResponseMs: 80,
  streamStallMs: 140,
  pollIntervalMs: 12
};

function withDomGlobals(domState, fn) {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');

  const query = selector => domState.query(selector);
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { querySelectorAll: query, querySelector: sel => query(sel)[0] ?? null, body: { innerText: domState.bodyText ?? '' } }
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: domState.online !== false }
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: domState.protocol ?? 'https:' }
  });

  try {
    return fn();
  } finally {
    restoreProp('document', prevDoc);
    restoreProp('navigator', prevNav);
    restoreProp('location', prevLoc);
  }
}

function restoreProp(key, desc) {
  if (desc) Object.defineProperty(globalThis, key, desc);
  else delete globalThis[key];
}

function makeNode({ text = '', insideUser = false } = {}) {
  return {
    innerText: text,
    textContent: text,
    closest(sel) {
      return sel === '[data-message-author-role="user"]' && insideUser ? {} : null;
    }
  };
}

function createFakePage(scenario) {
  const emitter = new EventEmitter();
  const state = {
    closed: false,
    uploads: [],
    submittedPrompts: [],
    repairCount: 0,
    regenerateClicks: 0,
    sendClicks: 0,
    bodyText: scenario.bodyText ?? '',
    online: scenario.online !== false,
    protocol: scenario.protocol ?? 'https:',
    promptVisible: scenario.promptVisible !== false,
    stopVisible: false,
    sendVisible: scenario.sendVisible !== false,
    sendEnabled: scenario.sendEnabled !== false,
    dilEmpty: false,
    retryButton: null,
    alerts: [...(scenario.initialAlerts ?? [])],
    assistants: [...(scenario.initialAssistants ?? [])],
    timers: []
  };

  function schedule(ms, fn) {
    const t = setTimeout(() => { if (!state.closed) fn(state, emitter); }, ms);
    state.timers.push(t);
  }

  function selectorMatches(selector) {
    if (selector.includes('role="alert"') || selector.includes('error')) {
      return state.alerts.map(a => typeof a === 'string' ? makeNode({ text: a }) : makeNode(a));
    }
    if (selector === '[data-dil-response]') return state.dilEmpty ? [makeNode({ text: '' })] : [];
    if (CHATGPT_DEFINITION.selectors.assistant.includes(selector)) {
      return state.assistants.map(text => makeNode({ text }));
    }
    if (selector.includes('regenerate') || selector.includes('Regenerate') || selector.includes('Retry') || selector.includes('Try again')) {
      return state.retryButton ? [makeNode({ text: state.retryButton })] : [];
    }
    return [];
  }

  function locator(selector) {
    const isPrompt = CHATGPT_DEFINITION.selectors.prompt.some(s => selector.includes(s) || selector === s);
    const isStop = CHATGPT_DEFINITION.selectors.stop.some(s => selector.includes(s) || selector === s);
    const isSend = selector.includes('send-button') || selector.includes('Send');
    const isRetry = selector.includes('regenerate') || selector.includes('Regenerate') || selector.includes('Retry') || selector.includes('Try again');

    const obj = {
      first: () => obj,
      last: () => obj,
      async isVisible() {
        if (isPrompt) return state.promptVisible;
        if (isStop) return state.stopVisible;
        if (isRetry) return Boolean(state.retryButton);
        if (isSend) return state.sendVisible;
        return false;
      },
      async isEnabled() {
        if (isSend) return state.sendEnabled;
        return true;
      },
      async fill(val) {
        if (scenario.fillThrows) throw new Error('fill unsupported on contenteditable');
        state.draftText = val;
      },
      async focus() {},
      async setInputFiles(file) {
        if (scenario.uploadFails) throw new Error('upload disabled');
        state.uploads.push({ name: file.name, bytes: file.buffer.length });
        scenario.onUpload?.(state, schedule);
      },
      async click() {
        if (isRetry && state.retryButton) {
          state.regenerateClicks += 1;
          scenario.onRegenerate?.(state, schedule);
          return;
        }
        if (isSend) {
          if (!state.sendEnabled) throw new Error('send button disabled');
          state.sendClicks += 1;
          const promptText = state.draftText ?? '';
          state.draftText = '';
          state.submittedPrompts.push(promptText);
          const turnIndex = state.submittedPrompts.length;
          if (turnIndex === 1) scenario.onSubmit?.(state, schedule, emitter, promptText);
          else scenario.onRepairSubmit?.(state, schedule, emitter, promptText, turnIndex);
        }
      },
      async waitFor() {}
    };
    return obj;
  }

  return {
    state,
    on: (ev, fn) => emitter.on(ev, fn),
    once: (ev, fn) => emitter.once(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => state.closed,
    async close() {
      state.closed = true;
      for (const t of state.timers) clearTimeout(t);
    },
    async goto(url) {
      if (scenario.onGoto) await scenario.onGoto(state, url);
    },
    async evaluate(fn, arg) {
      if (scenario.evaluateError) throw new Error(scenario.evaluateError);
      return withDomGlobals({ ...state, query: selectorMatches }, () => fn(arg));
    },
    locator,
    getByText(matcher) {
      const node = {
        first: () => node,
        async waitFor() {
          if (scenario.attachmentChipMissing) throw new Error(`Chip ${String(matcher)} not visible`);
          if (scenario.chipText) {
            const matches = matcher instanceof RegExp ? matcher.test(scenario.chipText) : String(matcher) === scenario.chipText;
            if (!matches) throw new Error(`Chip ${scenario.chipText} did not match ${String(matcher)}`);
          }
        }
      };
      return node;
    },
    keyboard: {
      async press() {},
      async insertText(t) { state.draftText = t; }
    }
  };
}

function makeAdapterAndRunner(scenarios) {
  const adapter = createBrowserUiServiceAdapter(CHATGPT_DEFINITION);
  const pages = [];
  let idx = 0;
  async function run(prompt, options = {}) {
    return adapter.sendPrompt(prompt, {
      timeouts: FAST_TIMEOUTS,
      ...options,
      createPage: async () => {
        const scenario = scenarios[Math.min(idx, scenarios.length - 1)];
        idx += 1;
        const page = createFakePage(scenario);
        pages.push(page);
        return page;
      }
    });
  }
  return { adapter, pages, run };
}

test('no-response failure fails fast and recovers automatically on fresh page', async () => {
  const { pages, run } = makeAdapterAndRunner([
    { onSubmit() { /* silent drop: no assistant, no stop button */ } },
    {
      onSubmit(state, schedule) {
        state.stopVisible = true;
        schedule(20, () => {
          state.stopVisible = false;
          state.assistants.push('{"kind":"final","content":"recovered_no_response"}');
        });
      }
    }
  ]);

  const metrics = {};
  const result = await run('hello', { metrics });
  assert.equal(result.kind, 'final');
  assert.equal(result.content, 'recovered_no_response');
  assert.equal(metrics.fresh_page_retries, 1);
  assert.deepEqual(metrics.retry_reasons, ['browser_no_response']);
  assert.equal(pages.length, 2);
  assert.ok(pages.every(p => p.isClosed()));
});

test('empty interactive container ([data-dil-response]) retries on fresh page and recovers', async () => {
  const { pages, run } = makeAdapterAndRunner([
    { onSubmit(state) { state.dilEmpty = true; } },
    { onSubmit(state) { state.assistants.push('{"kind":"final","content":"dil_recovered"}'); } }
  ]);

  const metrics = {};
  const result = await run('hello', { metrics });
  assert.equal(result.content, 'dil_recovered');
  assert.equal(metrics.fresh_page_retries, 1);
  assert.deepEqual(metrics.retry_reasons, ['browser_empty_response']);
  assert.ok(pages.every(p => p.isClosed()));
});

test('transient UI alert with Regenerate button recovers in-page without burning a second tab', async () => {
  const { pages, run } = makeAdapterAndRunner([
    {
      onSubmit(state, schedule) {
        state.assistants.push('partial output...');
        state.alerts.push('Error in body stream');
        state.retryButton = 'Regenerate';
        schedule(1, () => {});
      },
      onRegenerate(state, schedule) {
        state.alerts = [];
        state.retryButton = null;
        state.stopVisible = true;
        schedule(20, () => {
          state.stopVisible = false;
          state.assistants = ['{"kind":"final","content":"regenerated_ok"}'];
        });
      }
    }
  ]);

  const metrics = {};
  const result = await run('hello', { metrics });
  assert.equal(result.content, 'regenerated_ok');
  assert.equal(metrics.ui_error_recoveries, 1);
  assert.equal(metrics.fresh_page_retries ?? 0, 0);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].state.regenerateClicks, 1);
});

test('UI error inside assistant container does not go to repair loop and recovers on fresh page', async () => {
  const { pages, run } = makeAdapterAndRunner([
    {
      onSubmit(state) {
        state.assistants.push('Something went wrong. If this issue persists please contact us.');
      }
    },
    {
      onSubmit(state) {
        state.assistants.push('{"kind":"final","content":"fresh_tab_ok"}');
      }
    }
  ]);

  const metrics = {};
  const result = await run('hello', { metrics });
  assert.equal(result.content, 'fresh_tab_ok');
  assert.equal(metrics.fresh_page_retries, 1);
  assert.equal(pages[0].state.submittedPrompts.length, 1);
  assert.equal(pages.length, 2);
});

test('user code containing error/rate-limit phrases does not false-trigger UI error detector', async () => {
  const { pages, run } = makeAdapterAndRunner([
    {
      initialAlerts: [{ text: 'rate limit Something went wrong Error in body stream', insideUser: true }],
      bodyText: 'ChatGPT Debug session\nrate limit test\nSomething went wrong',
      onSubmit(state, schedule) {
        state.stopVisible = true;
        schedule(20, () => {
          state.stopVisible = false;
          state.assistants.push('{"kind":"final","content":"no_false_positive"}');
        });
      }
    }
  ]);

  const metrics = {};
  const result = await run('inspect test', { metrics });
  assert.equal(result.content, 'no_false_positive');
  assert.equal(metrics.fresh_page_retries ?? 0, 0);
  assert.equal(pages.length, 1);
});

test('stalled stream retries on fresh page when incomplete, and salvages when valid JSON already finished', async () => {
  const incomplete = makeAdapterAndRunner([
    {
      onSubmit(state) {
        state.stopVisible = true;
        state.assistants.push('{"kind":"tool_calls","tool_calls":[{"id":"c1"');
      }
    },
    {
      onSubmit(state) {
        state.assistants.push('{"kind":"final","content":"after_stall"}');
      }
    }
  ]);
  const m1 = {};
  const res1 = await incomplete.run('hi', { metrics: m1 });
  assert.equal(res1.content, 'after_stall');
  assert.deepEqual(m1.retry_reasons, ['browser_stream_stalled']);

  const completeStuckStop = makeAdapterAndRunner([
    {
      onSubmit(state) {
        state.stopVisible = true;
        state.assistants.push('{"kind":"final","content":"already_complete"}');
      }
    }
  ]);
  const m2 = {};
  const res2 = await completeStuckStop.run('hi', { metrics: m2 });
  assert.equal(res2.content, 'already_complete');
  assert.equal(m2.fresh_page_retries ?? 0, 0);
});

test('slow steady streaming past noResponseMs completes without premature timeout', async () => {
  const { pages, run } = makeAdapterAndRunner([
    {
      onSubmit(state, schedule) {
        state.stopVisible = true;
        schedule(40, () => state.assistants.push('{"kind":"final",'));
        schedule(90, () => { state.assistants[0] = '{"kind":"final","content":"slow'; });
        schedule(140, () => { state.assistants[0] = '{"kind":"final","content":"slow_but_steady"}'; });
        schedule(165, () => { state.stopVisible = false; });
      }
    }
  ]);

  const result = await run('slow task');
  assert.equal(result.content, 'slow_but_steady');
  assert.equal(pages.length, 1);
});

test('network navigation failure and mid-response page crash recover cleanly on fresh page', async () => {
  const { pages, run } = makeAdapterAndRunner([
    { async onGoto() { throw new Error('net::ERR_CONNECTION_RESET'); } },
    { onSubmit(state) { state.assistants.push('{"kind":"final","content":"net_recovered"}'); } }
  ]);
  const netMetrics = {};
  assert.equal((await run('hi', { metrics: netMetrics })).content, 'net_recovered');
  assert.deepEqual(netMetrics.retry_reasons, ['browser_navigation_failed']);
  assert.ok(pages.every(p => p.isClosed()));

  const crashRun = makeAdapterAndRunner([
    {
      onSubmit(_state, schedule, emitter) {
        schedule(15, () => emitter.emit('crash'));
      }
    },
    { onSubmit(state) { state.assistants.push('{"kind":"final","content":"crash_recovered"}'); } }
  ]);
  const crashMetrics = {};
  assert.equal((await crashRun.run('hi', { metrics: crashMetrics })).content, 'crash_recovered');
  assert.deepEqual(crashMetrics.retry_reasons, ['browser_page_crashed']);
  assert.ok(crashRun.pages.every(p => p.isClosed()));
});

test('CAPTCHA, rate limit, and login blocks fail immediately with zero auto-retries', async () => {
  const captchaRun = makeAdapterAndRunner([
    {
      promptVisible: false,
      bodyText: 'Just a moment... Verify you are human Cloudflare Turnstile'
    }
  ]);
  await assert.rejects(() => captchaRun.run('hi'), err => err.status === 503 && err.code === 'browser_human_verification_required');
  assert.equal(captchaRun.pages.length, 1);

  const rateLimitRun = makeAdapterAndRunner([
    {
      onSubmit(state) {
        state.alerts.push("You've reached our limit of messages. Please try again later.");
      }
    }
  ]);
  await assert.rejects(() => rateLimitRun.run('hi'), err => err.status === 429 && err.code === 'browser_rate_limited');
  assert.equal(rateLimitRun.pages.length, 1);

  const loginRun = makeAdapterAndRunner([
    { promptVisible: false, bodyText: 'Sign in to continue to your account' }
  ]);
  await assert.rejects(() => loginRun.run('hi'), err => err.status === 502 && err.code === 'browser_auth_required');
  assert.equal(loginRun.pages.length, 1);
});

test('unacceptable replies trigger repair with dynamic tool summary and fail closed when still unrepairable', async () => {
  const promptWithTool = [
    'Available tools from the current REST request:',
    JSON.stringify([{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }]),
    'Payload: fix bugs'
  ].join('\n');

  const decoy = parseEnvelope('First try ```json\n{"kind":"broken"}\n``` then {"kind":"tool_calls","tool_calls":[{"id":"call_1","name":"exec_command","arguments":"{\\"cmd\\":\\"npm test\\"}"}]}');
  assert.equal(decoy.kind, 'tool_calls');
  assert.deepEqual(decoy.tool_calls[0].arguments, { cmd: 'npm test' });

  const mdEscaped = parseEnvelope('{"kind":"tool_calls","tool_calls":[{"id":"c_md","name":"exec\\_command","arguments":{"cmd":"npm test"}}]}');
  assert.equal(mdEscaped.kind, 'tool_calls');
  assert.equal(mdEscaped.tool_calls[0].name, 'exec_command');

  const nonArrayCalls = parseEnvelope('{"kind":"tool_calls","tool_calls":{"id":"c1","name":"exec_command","arguments":{}}}');
  assert.match(nonArrayCalls.parse_error, /array/i);

  const { pages, run } = makeAdapterAndRunner([
    {
      fillThrows: true,
      onSubmit(state) {
        state.assistants.push('Let me check test/app.test.js first in plain prose.');
      },
      onRepairSubmit(state, _schedule, _emitter, repairPrompt) {
        assert.match(repairPrompt, /exec_command/);
        assert.match(repairPrompt, /do not say you cannot execute local tools/i);
        state.assistants.push('{"kind":"tool_calls","tool_calls":[{"id":"call_bad","name":"bash","arguments":{"cmd":"npm test"}}]}');
      }
    }
  ]);

  const metrics = {};
  await assert.rejects(
    () => run(promptWithTool, {
      metrics,
      validateEnvelope: env => validateRequestTools(env, { tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }] }, 'responses')
    }),
    err => /not present in this request: bash/i.test(err.message)
  );
  assert.equal(pages.length, 1);
  assert.equal(metrics.repair_count, 2);

  const repairedRun = makeAdapterAndRunner([
    {
      onSubmit(state) {
        state.assistants.push('I will inspect the files first.');
      },
      onRepairSubmit(state, _schedule, _emitter, repairPrompt) {
        assert.match(repairPrompt, /exec_command/);
        state.assistants.push('{"kind":"tool_calls","tool_calls":[{"id":"call_fixed","name":"exec_command","arguments":{"cmd":"npm test"}}]}');
      }
    }
  ]);
  const repairMetrics = {};
  const repaired = await repairedRun.run(promptWithTool, {
    metrics: repairMetrics,
    validateEnvelope: env => validateRequestTools(env, { tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }] }, 'responses')
  });
  assert.equal(repaired.kind, 'tool_calls');
  assert.equal(repaired.tool_calls[0].name, 'exec_command');
  assert.equal(repairMetrics.repair_count, 1);

  const note = buildAttachmentNote(`${promptWithTool}\n${'x'.repeat(13000)}`, 'browser-llm-bridge-prompt.txt');
  assert.match(note, /exec_command/);
  assert.match(note, /Never reply saying you cannot execute local tools/);
  const noToolsSummary = extractAttachmentToolSummary('No tools here');
  assert.equal(noToolsSummary.hasTools, false);
});

test('attachment upload failure fails fast and recovers cleanly, and AbortSignal releases slot', async () => {
  const longPrompt = `${'A'.repeat(13000)}\nAvailable tools from the current REST request:\n[]`;
  const uploadFailRun = makeAdapterAndRunner([
    {
      onUpload(state) {
        state.alerts.push('Failed to upload browser-llm-bridge-prompt.txt');
      },
      attachmentChipMissing: true
    },
    {
      onSubmit(state) {
        state.assistants.push('{"kind":"final","content":"attachment_recovered"}');
      }
    }
  ]);
  const res = await uploadFailRun.run(longPrompt);
  assert.equal(res.content, 'attachment_recovered');
  assert.equal(uploadFailRun.pages.length, 2);

  const renamedRun = makeAdapterAndRunner([
    {
      chipText: 'browser-llm-bridge-prompt(20261201-102841).txt',
      onSubmit(state) {
        state.assistants.push('{"kind":"final","content":"renamed_chip_ok"}');
      }
    }
  ]);
  const renamedRes = await renamedRun.run(longPrompt);
  assert.equal(renamedRes.content, 'renamed_chip_ok');
  assert.equal(renamedRun.pages.length, 1);

  const ac = new AbortController();
  const slowRun = makeAdapterAndRunner([
    { onSubmit() { setTimeout(() => ac.abort(new Error('client cancelled')), 20); } }
  ]);
  await assert.rejects(() => slowRun.run('hi', { signal: ac.signal }), /client cancelled/);
  assert.ok(slowRun.pages.every(p => p.isClosed()));

  const placeholderRun = makeAdapterAndRunner([
    {
      onSubmit(state, schedule) {
        state.assistants.push('ChatGPT said:');
        schedule(65, () => {
          state.assistants[0] = '{"kind":"final","content":"past_placeholder"}';
        });
      }
    }
  ]);
  const placeholderMetrics = {};
  const placeholderRes = await placeholderRun.run('hi', { metrics: placeholderMetrics });
  assert.equal(placeholderRes.content, 'past_placeholder');
  assert.equal(placeholderMetrics.repair_count ?? 0, 0);
});
