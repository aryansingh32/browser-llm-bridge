import { createHash } from 'node:crypto';
import { config } from './config.js';

const secretField = /^(authorization|proxy-authorization|cookie|cookies|set-cookie|(?:x[-_])?api[-_]?key|(?:access|refresh|session)[_-]?token|password|client[_-]?secret|private[_-]?key|aws_secret_access_key|secret|token)$/i;
const credentialLine = /(^|[\r\n])([ \t]*(?:proxy-)?authorization|cookie|set-cookie):[^\r\n]*/gi;
const bearerSecret = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi;
const tokenPrefixes = /\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const dbUrlSecret = /(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi;
const pemBlock = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function canonicalize(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
}

export function fingerprint(value) {
  if (typeof value === 'string') return createHash('sha256').update(value).digest('hex');
  const json = JSON.stringify(canonicalize(value));
  return createHash('sha256').update(json ?? 'null').digest('hex');
}

export function redactString(text) {
  return text
    .replace(credentialLine, '$1$2: [REDACTED]')
    .replace(bearerSecret, '$1[REDACTED]')
    .replace(tokenPrefixes, '[REDACTED]')
    .replace(dbUrlSecret, '$1[REDACTED]$3')
    .replace(pemBlock, '[REDACTED_PRIVATE_KEY]');
}

function redact(key, item) {
  if (secretField.test(key)) return '[REDACTED]';
  return typeof item === 'string' ? redactString(item) : item;
}

export function filtered(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value, redact));
}

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? '')) / 4);
}

export function effectiveCompactionThreshold() {
  const soft = config.BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS;
  const max = config.BRIDGE_CONTEXT_MAX_EST_TOKENS;
  if (!max) return soft;
  const pctLimit = Math.floor((max * config.BRIDGE_CONTEXT_COMPACT_THRESHOLD_PCT) / 100);
  return soft > 0 ? Math.min(soft, pctLimit) : pctLimit;
}

export function measureContext(prompt) {
  const characters = prompt.length;
  const estimatedTokens = estimateTokens(prompt);
  if (config.BRIDGE_CONTEXT_MAX_EST_TOKENS && estimatedTokens > config.BRIDGE_CONTEXT_MAX_EST_TOKENS) {
    throw Object.assign(new Error('Context exceeds the configured estimate budget. Compact or reduce the input explicitly.'), {
      status: 413, code: 'context_budget_exceeded'
    });
  }
  return { characters, estimated_tokens: estimatedTokens };
}

const callTypes = new Set(['function_call', 'custom_tool_call']);
const outputTypes = new Set(['function_call_output', 'custom_tool_call_output']);

function trackChatPendingCalls(item, pending) {
  if (item.role === 'assistant' && Array.isArray(item.tool_calls)) {
    for (const call of item.tool_calls) {
      if (call?.id) pending.set(call.id, call);
    }
    return;
  }
  if (item.role === 'tool' && item.tool_call_id) pending.delete(item.tool_call_id);
}

function trackItemPendingCalls(item, pending) {
  if (!item) return;
  if (item.call_id && callTypes.has(item.type)) { pending.set(item.call_id, item); return; }
  if (item.call_id && outputTypes.has(item.type)) { pending.delete(item.call_id); return; }
  trackChatPendingCalls(item, pending);
}

export function pendingCalls(items) {
  const pending = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    trackItemPendingCalls(item, pending);
  }
  return [...pending.values()];
}

export function pendingCallIds(items) {
  return new Set(pendingCalls(items).map(call => call.call_id ?? call.id).filter(Boolean));
}

export function describeHistory(input) {
  const items = Array.isArray(input) ? input : [input].filter(item => item !== undefined);
  const hashes = items.map(fingerprint);
  return { items: hashes.length, unique_items: new Set(hashes).size, hashes };
}

export function reconcileHistory(input, chain) {
  const current = describeHistory(input);
  const prior = new Set(chain.flatMap(turn => describeHistory(turn.request.input ?? turn.request.messages ?? undefined).hashes));
  return { ...current, matching_prior_items: current.hashes.filter(hash => prior.has(hash)).length };
}
