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

function findBalancedJsonObject(source) {
  const start = source.indexOf('{');
  if (start < 0) return null;

  let state = { depth: 0, inString: false, escaped: false };
  for (let index = start; index < source.length; index += 1) {
    state = transitionScannerState(state, source[index]);
    if (state.depth === 0 && !state.inString) return balancedJsonResult(source, start, index);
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

function extractJsonCandidate(text) {
  const rawTrimmed = String(text ?? '').trim();
  const fenceResult = stripSingleMarkdownFence(rawTrimmed);
  const balanced = findBalancedJsonObject(fenceResult.text);

  return {
    rawTrimmed,
    candidate: balanced?.json.trim() ?? null,
    warnings: balanced ? extractionWarnings(fenceResult, balanced) : []
  };
}

function parseJsonCandidate(candidate, text) {
  try {
    return { parsed: JSON.parse(candidate), error: null };
  } catch (error) {
    return { parsed: null, error: { message: error.message, text } };
  }
}

function parseBase(text, candidate, rawTrimmed, warnings) {
  return {
    raw: text,
    json_extracted: candidate !== rawTrimmed,
    ...(warnings.length > 0 ? { parse_warnings: warnings } : {})
  };
}

function normalizeToolCall(call, index) {
  const validArguments = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments);
  return {
    id: typeof call.id === 'string' && call.id ? call.id : `call_${Date.now()}_${index}`,
    name: call.name,
    arguments: validArguments ? call.arguments : {}
  };
}

function toolCallsEnvelope(parsed, base) {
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

function parsedJsonToEnvelope(parsed, base, text) {
  if (parsed?.kind === 'final') return finalEnvelope(parsed, base);
  if (parsed?.kind === 'tool_calls' && Array.isArray(parsed.tool_calls)) return toolCallsEnvelope(parsed, base);
  return unknownKindEnvelope(parsed, text);
}

export function parseEnvelope(text) {
  const { rawTrimmed, candidate, warnings } = extractJsonCandidate(text);
  if (!candidate) {
    return { kind: 'final', content: rawTrimmed, raw: text, parse_error: 'No JSON object found' };
  }

  const { parsed, error } = parseJsonCandidate(candidate, text);
  if (error) return { kind: 'final', content: String(text ?? '').trim(), raw: text, parse_error: error.message };

  return parsedJsonToEnvelope(parsed, parseBase(text, candidate, rawTrimmed, warnings), text);
}

function validToolCall(call) {
  return typeof call?.name === 'string'
    && call.name.length > 0
    && call.arguments
    && typeof call.arguments === 'object'
    && !Array.isArray(call.arguments);
}

export function isValidEnvelope(envelope) {
  if (!envelope || envelope.parse_error) return false;
  if (envelope.kind === 'final') return typeof envelope.content === 'string';
  if (envelope.kind === 'tool_calls') return Array.isArray(envelope.tool_calls) && envelope.tool_calls.every(validToolCall);
  return false;
}

function cryptoRandom() {
  return globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? `${Date.now()}${Math.random().toString(16).slice(2)}`;
}

function responseFunctionCallOutput(envelope) {
  return envelope.tool_calls.map((call, index) => ({
    type: 'function_call',
    id: `fc_${cryptoRandom()}`,
    call_id: call.id || `call_${index}`,
    name: call.name,
    arguments: JSON.stringify(call.arguments ?? {}),
    status: 'completed'
  }));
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

function responseOutput(envelope) {
  return envelope.kind === 'tool_calls' ? responseFunctionCallOutput(envelope) : responseMessageOutput(envelope);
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
    parallel_tool_calls: true,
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
    output: responseOutput(envelope),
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
