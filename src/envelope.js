import { customToolNamesFromResponses } from './tools.js';

function stripSingleMarkdownFence(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:json|javascript|js)?\s*([\s\S]*?)\s*```$/i);
  return match ? { text: match[1].trim(), usedFence: true } : { text: trimmed, usedFence: false };
}

function transitionStringState(state, char) {
  if (state.escaped) return { ...state, escaped: false };
  if (char === '\\') return { ...state, escaped: true };
  if (char === '"') return { ...state, inString: false };
  return state;
}

function transitionObjectState(state, char) {
  if (char === '"') return { ...state, inString: true };
  if (char === '{') return { ...state, depth: state.depth + 1 };
  if (char === '}') return { ...state, depth: state.depth - 1 };
  return state;
}

function transitionScannerState(state, char) {
  return state.inString ? transitionStringState(state, char) : transitionObjectState(state, char);
}

function balancedJsonResult(source, start, end) {
  return {
    json: source.slice(start, end + 1),
    prefix: source.slice(0, start).trim(),
    suffix: source.slice(end + 1).trim()
  };
}

function findBalancedJsonObject(source, fromIndex = 0) {
  const start = source.indexOf('{', fromIndex);
  if (start < 0) return null;

  let state = { depth: 0, inString: false, escaped: false };
  for (let index = start; index < source.length; index += 1) {
    state = transitionScannerState(state, source[index]);
    if (state.depth === 0 && !state.inString) return { ...balancedJsonResult(source, start, index), endIndex: index };
  }
  return { failedAt: start };
}

function isCandidateEnvelopeObject(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    return parsed?.kind === 'final' || (parsed?.kind === 'tool_calls' && Array.isArray(parsed.tool_calls));
  } catch {
    return false;
  }
}

function advanceScanCursor(match) {
  return match.failedAt !== undefined ? match.failedAt + 1 : match.endIndex + 1;
}

function pickKindFallback(firstKind, match) {
  if (firstKind) return firstKind;
  return /"kind"\s*:/.test(match.json) ? match : null;
}

function findEnvelopeBalancedJson(source) {
  let cursor = 0;
  let first = null;
  let firstKind = null;
  for (let count = 0; count < 50; count += 1) {
    const match = findBalancedJsonObject(source, cursor);
    if (!match) break;
    cursor = advanceScanCursor(match);
    if (match.failedAt !== undefined) continue;
    first ??= match;
    if (isCandidateEnvelopeObject(match.json)) return match;
    firstKind = pickKindFallback(firstKind, match);
  }
  return firstKind ?? first;
}

function extractFencedEnvelopeBlock(trimmed) {
  for (const match of trimmed.matchAll(/```(?:json|javascript|js)?\s*([\s\S]*?)\s*```/gi)) {
    const block = match[1].trim();
    const candidate = findEnvelopeBalancedJson(block)?.json ?? block;
    if (isCandidateEnvelopeObject(candidate)) return block;
  }
  return null;
}

function extractionWarnings(fenceResult, balanced) {
  const warnings = [];
  if (fenceResult.usedFence) {
    warnings.push('Response JSON was wrapped in a Markdown code fence; extracted JSON object.');
  }
  if (balanced.prefix || balanced.suffix) {
    warnings.push('Response contained text outside the JSON object; extracted the first balanced JSON object.');
  }
  return warnings;
}

function resolveCandidateText(rawTrimmed) {
  const fenceResult = stripSingleMarkdownFence(rawTrimmed);
  if (fenceResult.usedFence) return { candidateSource: fenceResult.text, usedFence: true };
  const fencedBlock = extractFencedEnvelopeBlock(rawTrimmed);
  return { candidateSource: fencedBlock ?? fenceResult.text, usedFence: Boolean(fencedBlock) };
}

function extractJsonCandidate(text) {
  const rawTrimmed = String(text ?? '').trim();
  const { candidateSource, usedFence } = resolveCandidateText(rawTrimmed);
  const balanced = findEnvelopeBalancedJson(candidateSource);
  const json = balanced?.json?.trim() ?? null;

  return {
    rawTrimmed,
    candidate: json,
    warnings: balanced ? extractionWarnings({ usedFence }, balanced) : []
  };
}

function stripMarkdownPunctuationEscapes(candidate) {
  let out = '';
  let escaped = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (escaped) {
      out += '_*~'.includes(ch) ? ch : `\\${ch}`;
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else {
      out += ch;
    }
  }
  return escaped ? `${out}\\` : out;
}

function parseJsonCandidate(candidate, text) {
  try {
    return { parsed: JSON.parse(candidate), error: null, markdownFixed: false };
  } catch (error) {
    if (!/\\[_*~]/.test(candidate)) return { parsed: null, error: { message: error.message, text }, markdownFixed: false };
    try {
      return { parsed: JSON.parse(stripMarkdownPunctuationEscapes(candidate)), error: null, markdownFixed: true };
    } catch (retryError) {
      return { parsed: null, error: { message: retryError.message, text }, markdownFixed: false };
    }
  }
}

function parseBase(text, candidate, rawTrimmed, warnings) {
  return {
    raw: text,
    json_extracted: candidate !== rawTrimmed,
    ...(warnings.length > 0 ? { parse_warnings: warnings } : {})
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function coerceToolArguments(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : { input: raw };
  } catch {
    return raw.trim() ? { input: raw } : null;
  }
}

function normalizeToolCall(call, index) {
  return {
    id: typeof call.id === 'string' && call.id ? call.id : `call_${Date.now()}_${index}`,
    name: call.name,
    arguments: coerceToolArguments(call.arguments) ?? call.arguments
  };
}

function toolCallsEnvelope(parsed, base) {
  if (!hasValidToolCalls(parsed.tool_calls)) {
    return { kind: 'tool_calls', ...base, parse_error: 'Each tool call needs a name and a JSON object for arguments.' };
  }
  return {
    kind: 'tool_calls',
    tool_calls: parsed.tool_calls.map(normalizeToolCall),
    ...base
  };
}

function finalEnvelope(parsed, base) {
  return {
    kind: 'final',
    content: String(parsed.content ?? ''),
    ...base
  };
}

function unknownKindEnvelope(parsed, text) {
  return {
    kind: 'final',
    content: String(parsed.content ?? text ?? '').trim(),
    raw: text,
    parse_error: 'Unknown JSON envelope kind'
  };
}

function nonArrayToolCallsEnvelope(text) {
  return { kind: 'final', content: String(text ?? '').trim(), raw: text, parse_error: 'Envelope "tool_calls" must be a JSON array' };
}

function parsedJsonToEnvelope(parsed, base, text) {
  if (parsed?.kind === 'final') return finalEnvelope(parsed, base);
  if (parsed?.kind === 'tool_calls') {
    return Array.isArray(parsed.tool_calls) ? toolCallsEnvelope(parsed, base) : nonArrayToolCallsEnvelope(text);
  }
  return unknownKindEnvelope(parsed, text);
}

export function parseEnvelope(text) {
  const { rawTrimmed, candidate, warnings } = extractJsonCandidate(text);
  if (!candidate) {
    return { kind: 'final', content: rawTrimmed, raw: text, parse_error: 'No JSON object found' };
  }

  const { parsed, error, markdownFixed } = parseJsonCandidate(candidate, text);
  if (error) return { kind: 'final', content: String(text ?? '').trim(), raw: text, parse_error: error.message };

  const allWarnings = markdownFixed ? [...warnings, 'Normalized Markdown punctuation escapes in JSON candidate.'] : warnings;
  return parsedJsonToEnvelope(parsed, parseBase(text, candidate, rawTrimmed, allWarnings), text);
}

function validToolCall(call) {
  return typeof call?.name === 'string'
    && call.name.length > 0
    && Boolean(coerceToolArguments(call.arguments));
}

function hasValidToolCalls(calls) {
  return Array.isArray(calls) && calls.length > 0 && calls.every(validToolCall);
}

export function isValidEnvelope(envelope) {
  if (!envelope || envelope.parse_error) return false;
  if (envelope.kind === 'final') return typeof envelope.content === 'string';
  if (envelope.kind === 'tool_calls') return hasValidToolCalls(envelope.tool_calls);
  return false;
}

function cryptoRandom() {
  return globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? `${Date.now()}${Math.random().toString(16).slice(2)}`;
}

function customInputString(args) {
  if (typeof args === 'string') return args;
  if (typeof args?.input === 'string') return args.input;
  return JSON.stringify(args ?? {});
}

function responseToolOutputItem(call, index, customNames) {
  if (customNames.has(call.name)) {
    return {
      type: 'custom_tool_call',
      id: `ctc_${cryptoRandom()}`,
      call_id: call.id || `call_${index}`,
      name: call.name,
      input: customInputString(call.arguments),
      status: 'completed'
    };
  }
  return {
    type: 'function_call',
    id: `fc_${cryptoRandom()}`,
    call_id: call.id || `call_${index}`,
    name: call.name,
    arguments: JSON.stringify(call.arguments ?? {}),
    status: 'completed'
  };
}

function responseMessageOutput(envelope) {
  return [
    {
      type: 'message',
      id: `msg_${cryptoRandom()}`,
      status: 'completed',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: envelope.content ?? '',
          annotations: []
        }
      ]
    }
  ];
}

function responseOutput(envelope, body) {
  if (envelope.kind !== 'tool_calls') return responseMessageOutput(envelope);
  const customNames = customToolNamesFromResponses(body);
  return envelope.tool_calls.map((call, index) => responseToolOutputItem(call, index, customNames));
}

function responseMetadata(envelope, browserService) {
  return {
    backend: browserService.backend,
    envelope_parse_error: envelope.parse_error ?? null,
    envelope_parse_warnings: envelope.parse_warnings ?? null,
    envelope_json_extracted: envelope.json_extracted ?? false
  };
}

function responseBaseFields(body, browserService, id, createdAt) {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: body?.max_output_tokens ?? null,
    model: body?.model ?? browserService.localModelId
  };
}

const REQUEST_FIELD_DEFAULTS = {
  previous_response_id: null,
  reasoning: null,
  temperature: null,
  text: null,
  tool_choice: 'auto',
  tools: [],
  top_p: null,
  truncation: 'disabled',
  user: null
};

function requestField(body, key) {
  const value = body?.[key];
  return value === undefined || value === null ? REQUEST_FIELD_DEFAULTS[key] : value;
}

function responseRequestFields(body) {
  return {
    parallel_tool_calls: body?.parallel_tool_calls ?? true,
    previous_response_id: requestField(body, 'previous_response_id'),
    reasoning: requestField(body, 'reasoning'),
    store: false,
    temperature: requestField(body, 'temperature'),
    text: requestField(body, 'text'),
    tool_choice: requestField(body, 'tool_choice'),
    tools: requestField(body, 'tools'),
    top_p: requestField(body, 'top_p'),
    truncation: requestField(body, 'truncation'),
    usage: null,
    user: requestField(body, 'user')
  };
}

export function envelopeToResponses(body, envelope, browserService) {
  return {
    ...responseBaseFields(body, browserService, `resp_${cryptoRandom()}`, Math.floor(Date.now() / 1000)),
    output: responseOutput(envelope, body),
    output_text: envelope.kind === 'final' ? envelope.content ?? '' : '',
    ...responseRequestFields(body),
    metadata: responseMetadata(envelope, browserService)
  };
}

function chatToolCall(call) {
  return {
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {})
    }
  };
}

function chatMessage(envelope) {
  if (envelope.kind !== 'tool_calls') return { role: 'assistant', content: envelope.content ?? '' };
  return {
    role: 'assistant',
    content: null,
    tool_calls: envelope.tool_calls.map(chatToolCall)
  };
}

export function envelopeToChatCompletion(body, envelope, browserService) {
  return {
    id: `chatcmpl_${cryptoRandom()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body?.model ?? browserService.localModelId,
    choices: [
      {
        index: 0,
        message: chatMessage(envelope),
        logprobs: null,
        finish_reason: envelope.kind === 'tool_calls' ? 'tool_calls' : 'stop'
      }
    ],
    usage: null,
    system_fingerprint: browserService.backend
  };
}
