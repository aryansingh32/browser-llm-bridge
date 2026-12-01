import { config } from './config.js';
import { effectiveCompactionThreshold, estimateTokens, fingerprint, pendingCallIds } from './context-engine.js';
import { callListFromItem, collectCallMetadata, extractMiddleSummary, maybeArchiveOutput, outputCallId, textOf } from './context-archive.js';

const syntheticUserRe = /^<(?:environment_context|permissions instructions|collaboration_mode|skills_instructions|app-context|user_instructions)\b/i;

function isAdditionalToolsItem(item) {
  return item?.type === 'additional_tools';
}

function isInstructionItem(item) {
  return ['system', 'developer'].includes(item?.role);
}

function isRealUserObjectiveItem(item) {
  if (item?.role !== 'user') return false;
  const text = textOf(item.content ?? item.text ?? item.input_text).trim();
  return Boolean(text) && !syntheticUserRe.test(text);
}

function instructionHash(item) {
  return fingerprint({ role: item.role, content: item.content ?? item.text ?? item.input_text });
}

function deduplicateItems(items, seenHashes, stats) {
  return items.filter(item => {
    if (isAdditionalToolsItem(item)) return false;
    if (!isInstructionItem(item)) return true;
    const hash = instructionHash(item);
    if (seenHashes.has(hash)) {
      stats.deduplicated_items += 1;
      return false;
    }
    seenHashes.add(hash);
    return true;
  });
}

function userMessageText(item) {
  if (item?.role !== 'user') return '';
  return textOf(item.content ?? item.text ?? item.input_text).trim();
}

function firstUserObjective(items) {
  let fallback = null;
  for (const item of items) {
    const text = userMessageText(item);
    if (!text) continue;
    if (!syntheticUserRe.test(text)) return text.slice(0, 2000);
    fallback ??= text.slice(0, 2000);
  }
  return fallback;
}

function hasPendingCall(item, pending) {
  const callId = outputCallId(item);
  if (callId && pending.has(callId)) return true;
  return callListFromItem(item).some(c => pending.has(c.call_id ?? c.id));
}

function isProtectedHeadItem(item, pending) {
  return isInstructionItem(item) || hasPendingCall(item, pending);
}

function partitionHeadAndMiddle(headSlice, pending) {
  const keptHead = [];
  const middle = [];
  let savedObjective = false;
  for (const item of headSlice) {
    if (isProtectedHeadItem(item, pending)) {
      keptHead.push(item);
      continue;
    }
    if (!savedObjective && isRealUserObjectiveItem(item)) {
      savedObjective = true;
      keptHead.push(item);
      continue;
    }
    middle.push(item);
  }
  return { keptHead, middle };
}

function compactMiddleItems(items, callsById, pending, stats) {
  const recentWindow = Math.max(2, config.BRIDGE_RECENT_VERBATIM_TURNS * 2);
  if (items.length <= recentWindow + 2) return items;
  const recentStart = Math.max(0, items.length - recentWindow);
  const { keptHead, middle } = partitionHeadAndMiddle(items.slice(0, recentStart), pending);
  if (!middle.length) return items;

  stats.compacted_turns += middle.length;
  stats.compaction_triggered = true;
  const summary = extractMiddleSummary(middle, callsById);
  const summaryItem = {
    role: 'developer',
    content: `[COMPACTED_HISTORY] Earlier turns (${middle.length} items) summarized losslessly (originals stored locally). Summary: ${JSON.stringify(summary)}`
  };
  return [...keptHead, summaryItem, ...items.slice(recentStart)];
}

function emptyStats() {
  return {
    deduplicated_items: 0,
    superseded_outputs: 0,
    archived_outputs: 0,
    compacted_turns: 0,
    compaction_triggered: false
  };
}

function finalizeStats({ stats, rawText, optimizedText, pending, objective }) {
  const rawChars = rawText.length;
  const optChars = optimizedText.length;
  const savedChars = Math.max(0, rawChars - optChars);
  return {
    ...stats,
    raw_characters: rawChars,
    optimized_characters: optChars,
    raw_estimated_tokens: estimateTokens(rawText),
    optimized_estimated_tokens: estimateTokens(optimizedText),
    saved_characters: savedChars,
    saved_percent: rawChars > 0 ? Number(((savedChars / rawChars) * 100).toFixed(2)) : 0,
    original_objective_preserved: Boolean(objective),
    pending_calls_preserved: pending.size
  };
}

function exceedsThreshold(threshold, overheadChars, payload) {
  return threshold > 0 && estimateTokens('x'.repeat(overheadChars) + JSON.stringify(payload)) > threshold;
}

export function optimizeFlatItems(rawItems, { extraOverheadChars = 0, existingInstructionHashes = [] } = {}) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  const stats = emptyStats();
  const blobs = new Map();
  const deduped = deduplicateItems(items, new Set(existingInstructionHashes), stats);
  const pending = pendingCallIds(deduped);
  const { callsById, latestBySig } = collectCallMetadata(deduped);
  const recentStart = Math.max(0, deduped.length - config.BRIDGE_RECENT_VERBATIM_TURNS * 2);
  let processed = deduped.map((item, idx) => maybeArchiveOutput(item, idx, { recentStart, pending, callsById, latestBySig, blobs, stats }));
  if (exceedsThreshold(effectiveCompactionThreshold(), extraOverheadChars, processed)) {
    processed = compactMiddleItems(processed, callsById, pending, stats);
  }
  const objective = firstUserObjective(processed);
  return {
    items: processed,
    objective,
    blobsToStore: [...blobs.values()],
    stats: finalizeStats({ stats, rawText: JSON.stringify(items), optimizedText: JSON.stringify(processed), pending, objective })
  };
}

function normalizeTurnInput(input) {
  if (Array.isArray(input)) return input;
  if (typeof input === 'string') return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }];
  return [];
}

function chainTurnItems(turn) {
  return {
    reqItems: normalizeTurnInput(turn.request?.input),
    resItems: Array.isArray(turn.response?.output) ? turn.response.output : []
  };
}

function stripDuplicateChainInstructions(chain, bodyInstructions, stats) {
  const seen = new Set(bodyInstructions ? [fingerprint(bodyInstructions)] : []);
  return chain.map(turn => {
    const inst = turn.request?.instructions;
    if (!inst) return turn;
    const hash = fingerprint(inst);
    if (seen.has(hash)) {
      stats.deduplicated_items += 1;
      return { ...turn, request: { ...turn.request, instructions: null } };
    }
    seen.add(hash);
    return turn;
  });
}

function cloneEmptyChain(chain) {
  return chain.map(turn => ({
    ...turn,
    request: { ...turn.request, input: Array.isArray(turn.request?.input) ? [] : turn.request?.input },
    response: { ...turn.response, output: [] }
  }));
}

function pushProcessedEntry(rebuiltChain, entry, item) {
  const target = rebuiltChain[entry.turnIndex];
  if (entry.part !== 'req') {
    target.response.output.push(item);
    return;
  }
  if (Array.isArray(target.request.input)) target.request.input.push(item);
}

function distributeFlatItem(idx, item, ctx) {
  if (isAdditionalToolsItem(item)) return;
  if (isInstructionItem(item)) {
    const h = instructionHash(item);
    if (ctx.seenInst.has(h)) { ctx.stats.deduplicated_items += 1; return; }
    ctx.seenInst.add(h);
  }
  if (idx >= ctx.chainEntries.length) {
    if (ctx.currentIsArray) ctx.rebuiltCurrent.push(maybeArchiveOutput(item, idx, ctx.archiveCtx));
    return;
  }
  const entry = ctx.chainEntries[idx];
  pushProcessedEntry(ctx.rebuiltChain, entry, maybeArchiveOutput(item, idx, ctx.archiveCtx));
}

function processChainAndCurrent({ dedupedChain, body, stats, blobs }) {
  const chainEntries = dedupedChain.flatMap((turn, turnIndex) => {
    const { reqItems, resItems } = chainTurnItems(turn);
    return [...reqItems.map(item => ({ turnIndex, part: 'req', item })), ...resItems.map(item => ({ turnIndex, part: 'res', item }))];
  });
  const currentIsArray = Array.isArray(body?.input);
  const allFlat = [...chainEntries.map(e => e.item), ...(currentIsArray ? body.input : [])];
  const pending = pendingCallIds(allFlat);
  const { callsById, latestBySig } = collectCallMetadata(allFlat);
  const recentStart = Math.max(0, allFlat.length - config.BRIDGE_RECENT_VERBATIM_TURNS * 2);
  const ctx = {
    chainEntries,
    currentIsArray,
    rebuiltChain: cloneEmptyChain(dedupedChain),
    rebuiltCurrent: [],
    seenInst: new Set(),
    stats,
    archiveCtx: { recentStart, pending, callsById, latestBySig, blobs, stats }
  };
  allFlat.forEach((item, idx) => distributeFlatItem(idx, item, ctx));
  return { rebuiltChain: ctx.rebuiltChain, rebuiltCurrent: ctx.rebuiltCurrent, currentIsArray, allFlat, pending, callsById };
}

function middleTurnInstructions(turns) {
  const texts = [];
  const seen = new Set();
  for (const turn of turns) {
    const inst = turn.request?.instructions;
    if (!inst) continue;
    const h = fingerprint(inst);
    if (seen.has(h)) continue;
    seen.add(h);
    texts.push({ role: 'system', content: inst });
  }
  return texts;
}

function compactChainTurns(chain, callsById, pending, stats) {
  const keepRecent = Math.min(config.BRIDGE_RECENT_VERBATIM_TURNS, chain.length - 1);
  const middleTurns = chain.slice(1, chain.length - keepRecent);
  if (!middleTurns.length) return chain;

  const middleFlat = middleTurns.flatMap(t => {
    const { reqItems, resItems } = chainTurnItems(t);
    return [...reqItems, ...resItems];
  });
  const pendingInMiddle = middleFlat.filter(item => hasPendingCall(item, pending));
  const keptInst = middleTurnInstructions(middleTurns);
  stats.compacted_turns += middleTurns.length;
  stats.compaction_triggered = true;
  const anchorId = chain[chain.length - keepRecent - 1].id;
  const compactTurn = {
    id: `cmp_auto_${anchorId}`,
    endpoint: 'compact',
    request: { previous_response_id: chain[0].id, instructions: null, input: null, tool_names: [] },
    response: {
      id: `cmp_auto_${anchorId}`,
      output: [
        ...keptInst,
        ...pendingInMiddle,
        { role: 'developer', content: `[COMPACTED_CHAIN_HISTORY] Summarized ${middleTurns.length} earlier turn(s) (lossless records retained in database). Summary: ${JSON.stringify(extractMiddleSummary(middleFlat, callsById))}` }
      ],
      output_text: ''
    }
  };
  return [chain[0], compactTurn, ...chain.slice(chain.length - keepRecent)];
}

function resolveObjective(allFlat, body) {
  const fromItems = firstUserObjective(allFlat);
  if (fromItems) return fromItems;
  return typeof body?.input === 'string' ? body.input.slice(0, 2000) : null;
}

function shouldCompactChain(chain, threshold, overhead, state) {
  return chain.length > config.BRIDGE_RECENT_VERBATIM_TURNS && exceedsThreshold(threshold, overhead, state);
}

function applyCompaction(opts) {
  const { chain, input, currentIsArray, body, callsById, pending, stats } = opts;
  const threshold = effectiveCompactionThreshold();
  const instLen = body?.instructions ? body.instructions.length : 0;
  const overhead = instLen + JSON.stringify(body?.tools ?? []).length;
  let finalChain = chain;
  let finalInput = input;

  if (shouldCompactChain(finalChain, threshold, overhead, { finalInput, finalChain })) {
    finalChain = compactChainTurns(finalChain, callsById, pending, stats);
  }
  if (currentIsArray && exceedsThreshold(threshold, overhead, { finalInput, finalChain })) {
    finalInput = compactMiddleItems(finalInput, callsById, pending, stats);
  }
  return { finalChain, finalInput };
}

function rawInputValue(currentIsArray, rebuiltCurrent, body) {
  return currentIsArray ? rebuiltCurrent : body?.input;
}

function combinedJson(body, input, chain) {
  return JSON.stringify({ instructions: body?.instructions ?? null, input: input ?? null, chain });
}

export function optimizeResponsesContext({ body, chain }) {
  const rawCombined = combinedJson(body, body?.input, chain);
  const stats = emptyStats();
  const blobs = new Map();
  const dedupedChain = stripDuplicateChainInstructions(chain, body?.instructions, stats);
  const { rebuiltChain, rebuiltCurrent, currentIsArray, allFlat, pending, callsById } = processChainAndCurrent({
    dedupedChain, body, stats, blobs
  });
  const { finalChain, finalInput } = applyCompaction({
    chain: rebuiltChain,
    input: rawInputValue(currentIsArray, rebuiltCurrent, body),
    currentIsArray,
    body,
    callsById,
    pending,
    stats
  });

  const objective = resolveObjective(allFlat, body);
  const optCombined = combinedJson(body, finalInput, finalChain);
  return {
    chain: finalChain,
    input: finalInput,
    objective,
    blobsToStore: [...blobs.values()],
    stats: finalizeStats({ stats, rawText: rawCombined, optimizedText: optCombined, pending, objective })
  };
}
