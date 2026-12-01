import { performance } from 'node:perf_hooks';
import { config } from './config.js';
import { db } from './state-db.js';
import { fingerprint, measureContext, reconcileHistory } from './context-engine.js';
import { textOf } from './context-archive.js';
import { optimizeFlatItems, optimizeResponsesContext } from './context-optimizer.js';
import { buildCheckpoint, deriveCheckpoint, validateContinuation, validateNewCallIds } from './checkpoints.js';
import { loadPreviousResponseChain, saveResponseRecord } from './response-store.js';
import { loadSessionAndReplay, loadSessionChain, resolveSession, saveSessionTurn, serializeSession } from './session-manager.js';
import { clearSession } from './session-lifecycle.js';
import { envelopeToChatCompletion, envelopeToResponses } from './envelope.js';
import { buildChatCompletionsBrowserPrompt, buildResponsesBrowserPrompt } from './prompt-builder.js';
import { projectContext } from './project-context.js';
import { learnFromTurn } from './memory-store.js';
import { recordSkillOutcome } from './skills-engine.js';
import { validateRequestTools, validateToolDefinitions } from './tools.js';
import { recordMetricsSample } from './metrics.js';

function wireCompaction(body, chain) {
  const { output, checkpoint, blobsToStore } = buildCheckpoint(body, chain);
  return {
    checkpoint,
    blobsToStore,
    response: {
      id: `cmp_${crypto.randomUUID().replaceAll('-', '')}`,
      object: 'response.compaction',
      created_at: Math.floor(Date.now() / 1000),
      output,
      usage: null
    }
  };
}

function extractQueryText(body) {
  const source = body?.input ?? body?.messages;
  if (typeof source === 'string') return source.slice(-1500);
  if (!Array.isArray(source)) return '';
  const tail = source.slice(-4).map(item => textOf(item?.content ?? item?.output ?? item?.text ?? '')).join('\n');
  return tail.slice(-1500);
}

function itemText(item) {
  return textOf(item.content ?? item.text ?? item.input_text);
}

function singleUserItem(source) {
  if (!Array.isArray(source) || source.length !== 1) return null;
  const [first] = source;
  return first?.role === 'user' ? first : null;
}

function standaloneCommandText(body) {
  const source = body?.input ?? body?.messages;
  if (typeof source === 'string') return source;
  const item = singleUserItem(source);
  return item ? itemText(item) : '';
}

function commandFromRequest(body, req) {
  const headerCmd = req.get('x-bridge-command')?.trim().toLowerCase();
  if (headerCmd && ['new', 'clear', 'compact'].includes(headerCmd)) {
    return { command: headerCmd, standalone: false };
  }
  const match = standaloneCommandText(body).trim().match(/^\/(new|clear|compact)$/i);
  return match ? { command: match[1].toLowerCase(), standalone: true } : { command: null, standalone: false };
}

function buildContextStats(prompt, optStats, supplemental, history) {
  return {
    ...measureContext(prompt),
    ...optStats,
    source_history: history,
    project_context_characters: JSON.stringify(supplemental).length,
    skills: supplemental.skills.map(({ id, version }) => ({ id, version })),
    memories_injected: supplemental.memories.length,
    files_injected: supplemental.files.length,
    stale_memories_skipped: supplemental.stale_memories_skipped
  };
}

function preparePrompt({ body, api, service, chain, supplemental }) {
  const ctxStarted = performance.now();
  if (api === 'chat') {
    const opt = optimizeFlatItems(body.messages, { extraOverheadChars: JSON.stringify(body?.tools ?? []).length });
    return buildChatCompletionsBrowserPrompt(body, service, { projectContext: supplemental, messagesOverride: opt.items })
      .then(prompt => ({ prompt, opt, contextMs: Math.round(performance.now() - ctxStarted) }));
  }
  const opt = optimizeResponsesContext({ body, chain });
  return buildResponsesBrowserPrompt(body, service, { previousResponseChain: opt.chain, projectContext: supplemental, inputOverride: opt.input })
    .then(prompt => ({ prompt, opt, contextMs: Math.round(performance.now() - ctxStarted) }));
}

async function generate({ body, api, service, chain, supplemental, signal, metrics }) {
  if (api === 'compact') {
    const result = wireCompaction(body, chain);
    if (config.BRIDGE_DERIVE_CHECKPOINTS) await deriveCheckpoint(service, result, signal, metrics);
    return result;
  }
  validateToolDefinitions(body, api);
  validateContinuation(body.input, chain);
  const { prompt, opt, contextMs } = await preparePrompt({ body, api, service, chain, supplemental });
  metrics.context_ms = contextMs;
  const history = reconcileHistory(body.input ?? body.messages, chain);
  Object.assign(metrics, buildContextStats(prompt, opt.stats, supplemental, history));

  const validateEnvelope = candidate => {
    validateRequestTools(candidate, body, api);
    validateNewCallIds(candidate, body.input ?? body.messages, chain);
  };
  const started = performance.now();
  const envelope = await service.sendPrompt(prompt, { signal, metrics, validateEnvelope });
  metrics.provider_ms = Math.max(0, Math.round(performance.now() - started) - (metrics.browser_queue_ms ?? 0));
  signal.throwIfAborted();

  const valStarted = performance.now();
  validateEnvelope(envelope);
  metrics.validation_ms = Math.round(performance.now() - valStarted);
  const response = api === 'chat'
    ? envelopeToChatCompletion(body, envelope, service)
    : envelopeToResponses(body, envelope, service);
  return { envelope, response, title: opt.objective, blobsToStore: opt.blobsToStore };
}

function requestForHistory(body) {
  return {
    input: body.input ?? null, messages: body.messages ?? null, instructions: body.instructions ?? null,
    tool_names: (Array.isArray(body.tools) ? body.tools : []).map(tool => tool?.name ?? tool?.function?.name).filter(Boolean),
    previous_response_id: body.previous_response_id ?? null
  };
}

function instructionItems(body) {
  const items = body.input ?? body.messages;
  return Array.isArray(items) ? items.filter(item => ['system', 'developer'].includes(item?.role)) : [];
}

async function loadStatefulInputs(args, session, key, hash) {
  const { body, clearBeforeRun } = args;
  const dbStart = performance.now();
  const replay = await loadSessionAndReplay(session, key, hash);
  if (replay) return { replay, dbReadMs: Math.round(performance.now() - dbStart) };
  if (clearBeforeRun) {
    await clearSession(session.scope, session.id, { keepMemories: true });
    session.previous = null;
  }
  const [chain, supplemental] = await Promise.all([
    loadSessionChain(session.id, session.previous),
    projectContext(body.bridge_context, session.id, { scopeHash: session.scope, queryText: extractQueryText(body) })
  ]);
  return { replay: null, chain, supplemental, dbReadMs: Math.round(performance.now() - dbStart) };
}

async function performStateful(args, session, key, metrics) {
  const { body, api, signal } = args;
  const hash = fingerprint([api, body, Boolean(args.clearBeforeRun)]);
  const loaded = await loadStatefulInputs(args, session, key, hash);
  metrics.database_read_ms = loaded.dbReadMs;
  if (loaded.replay) {
    metrics.replayed = true;
    return { response: api === 'responses' ? { ...loaded.replay, tools: body.tools ?? [] } : loaded.replay };
  }

  const outcome = await generate({ ...args, chain: loaded.chain, supplemental: loaded.supplemental, metrics });
  signal.throwIfAborted();
  const { tools: _tools, ...stored } = outcome.response;
  const saveStarted = performance.now();
  await saveSessionTurn(session, {
    response: stored, request: api === 'compact' ? {} : requestForHistory(body), endpoint: api, hash, key,
    instructions: [body.instructions, ...instructionItems(body)], tools: body.tools,
    checkpoint: outcome.checkpoint, title: outcome.title, blobsToStore: outcome.blobsToStore, metrics, signal
  });
  await learnFromTurn({
    scopeHash: session.scope,
    items: [...(Array.isArray(body.input) ? body.input : []), ...(Array.isArray(body.messages) ? body.messages : []), ...(stored.output ?? [])]
  });
  metrics.database_write_ms = Math.round(performance.now() - saveStarted);
  return outcome;
}

async function recordAttempt(session, endpoint, { outcome, status, metrics, envelope }) {
  recordMetricsSample({ outcome, api: endpoint, metrics, envelope });
  await recordSkillOutcome(session.scope, (metrics.skills ?? []).map(s => s.id), outcome === 'completed').catch(() => {});
  await db.query(
    'INSERT INTO bridge_attempts (session_id, endpoint, outcome, status, metrics) VALUES ($1,$2,$3,$4,$5)',
    [session.id, endpoint, outcome, status, metrics]
  ).catch(() => {});
}

async function runStateful(args, session, key) {
  const queued = performance.now();
  return serializeSession(session.id, async () => {
    const metrics = { session_queue_ms: Math.round(performance.now() - queued) };
    try {
      args.signal.throwIfAborted();
      const result = await performStateful(args, session, key, metrics);
      metrics.total_ms = Math.round(performance.now() - queued);
      await recordAttempt(session, args.api, { outcome: metrics.replayed ? 'replayed' : 'completed', status: 200, metrics, envelope: result.envelope });
      return result;
    } catch (error) {
      metrics.total_ms = Math.round(performance.now() - queued);
      await recordAttempt(session, args.api, { outcome: args.signal.aborted ? 'canceled' : 'failed', status: error.status ?? null, metrics });
      throw error;
    }
  });
}

async function inferFileMode(args) {
  const metrics = {};
  const previous = args.api === 'chat' || args.clearBeforeRun || args.forceNew ? null : args.body.previous_response_id;
  const chain = await loadPreviousResponseChain(previous);
  const supplemental = await projectContext(args.body.bridge_context, null, { queryText: extractQueryText(args.body) });
  const outcome = await generate({ ...args, chain, supplemental, metrics });
  if (args.api === 'responses' || args.api === 'compact') {
    await saveResponseRecord({ requestBody: args.body, response: outcome.response, envelope: outcome.envelope, endpoint: args.api });
  }
  recordMetricsSample({ outcome: 'completed', api: args.api, metrics, envelope: outcome.envelope });
  return outcome;
}

function localCommandResponse(command, api, body, service) {
  const message = command === 'new' ? 'Started a new local bridge session.' : 'Cleared active bridge session context.';
  const envelope = { kind: 'final', content: message };
  const response = api === 'chat'
    ? envelopeToChatCompletion(body, envelope, service)
    : envelopeToResponses(body, envelope, service);
  return { envelope, response };
}

function isStandaloneReset(standalone, command) {
  return standalone && (command === 'new' || command === 'clear');
}

function resolvedPreviousId(effectiveApi, command, body) {
  if (effectiveApi === 'chat' || command === 'new') return null;
  return body.previous_response_id;
}

export async function infer(args, req, res) {
  const { command, standalone } = commandFromRequest(args.body, req);
  const effectiveApi = command === 'compact' ? 'compact' : args.api;
  const previous = resolvedPreviousId(effectiveApi, command, args.body);

  if (!db) {
    if (isStandaloneReset(standalone, command)) return localCommandResponse(command, args.api, args.body, args.service);
    return inferFileMode({ ...args, api: effectiveApi, forceNew: command === 'new', clearBeforeRun: command === 'clear' });
  }

  const session = await resolveSession(req, previous, { forceNew: command === 'new' });
  res.setHeader('x-bridge-session-id', session.id);
  if (isStandaloneReset(standalone, command)) {
    if (command === 'clear') await serializeSession(session.id, () => clearSession(session.scope, session.id, { keepMemories: true }));
    return localCommandResponse(command, args.api, args.body, args.service);
  }
  return runStateful({ ...args, api: effectiveApi, clearBeforeRun: command === 'clear' }, session, req.get('idempotency-key'));
}
