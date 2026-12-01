import { config } from './config.js';
import { fingerprint } from './context-engine.js';

const errorLineRe = /(?:^|\s)(?:TypeError|SyntaxError|ReferenceError|AssertionError|RangeError|Error:|Traceback\b|ENOENT\b|ECONNREFUSED\b|FAIL(?:\b|:)|exit[_ ]code[: ]+[1-9])/i;
const ignoreErrorRe = /(?:\b(?:0\s+fail(?:ed|ures?)?|import\s+.*assert|error:\s*[|>-])|(?:^|\s)#\s*fail\s+0\b)/i;
const pathArgKeys = ['path', 'file', 'file_path', 'target_file', 'filename'];
const callItemTypes = new Set(['function_call', 'custom_tool_call']);
const outputItemTypes = new Set(['function_call_output', 'custom_tool_call_output']);

export function isRealErrorLine(line) {
  return errorLineRe.test(line) && !ignoreErrorRe.test(line);
}

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content ? JSON.stringify(content) : '';
  return content.map(part => {
    if (typeof part === 'string') return part;
    return part?.text ?? part?.input_text ?? JSON.stringify(part);
  }).join('\n');
}

function isPlainObject(raw) {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

export function parseArgsObject(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractPathHint(args) {
  const obj = parseArgsObject(args);
  if (!obj) return null;
  for (const key of pathArgKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function isOutputItem(item) {
  return outputItemTypes.has(item?.type) || item?.role === 'tool';
}

export function outputCallId(item) {
  if (!item) return null;
  return item.call_id ?? item.tool_call_id ?? null;
}

export function callListFromItem(item) {
  if (callItemTypes.has(item?.type)) return [item];
  if (item?.role === 'assistant' && Array.isArray(item.tool_calls)) return item.tool_calls;
  return [];
}

function addCallToMap(map, id, name, args) {
  if (!id) return;
  const sig = fingerprint([name ?? '', parseArgsObject(args) ?? args ?? '']);
  map.set(id, { name: name ?? 'tool', sig, pathHint: extractPathHint(args) });
}

function registerCallMeta(map, item) {
  for (const call of callListFromItem(item)) {
    const fn = call.function ?? call;
    const id = call.call_id ?? call.id;
    addCallToMap(map, id, fn.name, fn.arguments);
  }
}

export function collectCallMetadata(items) {
  const callsById = new Map();
  const latestBySig = new Map();
  items.forEach((item, index) => {
    registerCallMeta(callsById, item);
    if (!isOutputItem(item)) return;
    const meta = callsById.get(outputCallId(item));
    if (meta) latestBySig.set(meta.sig, index);
  });
  return { callsById, latestBySig };
}

function outputRawText(item) {
  if (typeof item?.output === 'string') return item.output;
  if (item?.output !== undefined) return JSON.stringify(item.output);
  return textOf(item?.content);
}

function withReplacedOutput(item, summaryText) {
  return item?.role === 'tool' ? { ...item, content: summaryText } : { ...item, output: summaryText };
}

function digestLargeOutput(raw, hash, meta) {
  const errors = raw.split(/\r?\n/).filter(isRealErrorLine).slice(0, 12);
  const pathPart = meta?.pathHint ? ` path=${meta.pathHint}` : '';
  const name = meta?.name ?? 'tool';
  const parts = [`[archived:${hash.slice(0, 12)} tool=${name}${pathPart} chars=${raw.length}]`, `HEAD:\n${raw.slice(0, 420)}`];
  if (errors.length) parts.push(`SIGNALS:\n${errors.join('\n').slice(0, 800)}`);
  if (raw.length > 900) parts.push(`TAIL:\n${raw.slice(-360)}`);
  return parts.join('\n');
}

function isArchivableOutput(item, index, ctx) {
  if (!isOutputItem(item) || index >= ctx.recentStart) return false;
  const callId = outputCallId(item);
  return !callId || !ctx.pending.has(callId);
}

function isSuperseded(meta, index, latestBySig) {
  const latestIdx = meta ? latestBySig.get(meta.sig) : undefined;
  return latestIdx !== undefined && latestIdx > index;
}

export function maybeArchiveOutput(item, index, ctx) {
  if (!isArchivableOutput(item, index, ctx)) return item;
  const raw = outputRawText(item);
  const meta = ctx.callsById.get(outputCallId(item)) ?? null;
  const superseded = isSuperseded(meta, index, ctx.latestBySig);
  if (!superseded && raw.length <= config.BRIDGE_LARGE_OUTPUT_CHARS) return item;

  const hash = fingerprint(raw);
  ctx.blobs.set(hash, { contentHash: hash, kind: 'tool_output', byteSize: Buffer.byteLength(raw), content: raw });
  if (superseded) {
    ctx.stats.superseded_outputs += 1;
    const pathText = meta.pathHint ? ` (${meta.pathHint})` : '';
    return withReplacedOutput(item, `[superseded tool output for ${meta.name}${pathText}; latest result appears later; archived:${hash.slice(0, 12)}]`);
  }
  ctx.stats.archived_outputs += 1;
  return withReplacedOutput(item, digestLargeOutput(raw, hash, meta));
}

function recordCallSummary(calls, files, actions) {
  for (const call of calls) {
    const fn = call.function ?? call;
    const name = fn.name ?? 'tool';
    const pathHint = extractPathHint(fn.arguments);
    if (pathHint) files.add(pathHint);
    actions.push(`call:${name}${pathHint ? `(${pathHint})` : ''}`);
  }
}

const archiveRefRe = /\barchived:([a-f0-9]{8,64})/gi;

function recordOutputSummary(item, acc, callsById) {
  const raw = outputRawText(item);
  const errLine = raw.split(/\r?\n/).find(isRealErrorLine);
  if (errLine && acc.errors.length < 8) acc.errors.push(errLine.trim().slice(0, 200));
  for (const m of raw.matchAll(archiveRefRe)) acc.archivedRefs.add(m[1]);
  const meta = callsById.get(outputCallId(item));
  if (meta?.pathHint) acc.files.add(meta.pathHint);
}

function summarizeMiddleItem(item, acc, callsById) {
  const calls = callListFromItem(item);
  if (calls.length) {
    recordCallSummary(calls, acc.files, acc.actions);
    return;
  }
  if (isOutputItem(item)) {
    recordOutputSummary(item, acc, callsById);
    return;
  }
  const role = item?.role;
  if (role !== 'assistant' && role !== 'user') return;
  const text = textOf(item.content ?? item.text).trim();
  if (text) acc.actions.push(`${role}: ${text.slice(0, 180)}`);
}

export function extractMiddleSummary(middle, callsById) {
  const acc = { files: new Set(), errors: [], actions: [], archivedRefs: new Set() };
  for (const item of middle) summarizeMiddleItem(item, acc, callsById);
  return {
    type: 'compacted_history',
    files_touched: [...acc.files].slice(0, 30),
    errors_seen: acc.errors,
    archived_refs: [...acc.archivedRefs].slice(0, 20),
    steps_digest: acc.actions.slice(-24)
  };
}
