function stripSingleMarkdownFence(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:json|javascript|js)?\s*([\s\S]*?)\s*```$/i);
  return match ? { text: match[1].trim(), usedFence: true } : { text: trimmed, usedFence: false };
}

function findBalancedJsonObject(source) {
  const start = source.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const char = source[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          json: source.slice(start, index + 1),
          prefix: source.slice(0, start).trim(),
          suffix: source.slice(index + 1).trim()
        };
      }
    }
  }

  return null;
}

function extractJsonCandidate(text) {
  const rawTrimmed = String(text ?? '').trim();
  const fenceResult = stripSingleMarkdownFence(rawTrimmed);
  const balanced = findBalancedJsonObject(fenceResult.text);

  if (!balanced) {
    return { rawTrimmed, candidate: null, warnings: [] };
  }

  const warnings = [];
  if (fenceResult.usedFence) {
    warnings.push('Response JSON was wrapped in a Markdown code fence; extracted JSON object.');
  }
  if (balanced.prefix || balanced.suffix) {
    warnings.push('Response contained text outside the JSON object; extracted the first balanced JSON object.');
  }

  return {
    rawTrimmed,
    candidate: balanced.json.trim(),
    warnings
  };
}

export function parseEnvelope(text) {
  const { rawTrimmed, candidate, warnings } = extractJsonCandidate(text);
  if (!candidate) {
    return { kind: 'final', content: rawTrimmed, raw: text, parse_error: 'No JSON object found' };
  }

  try {
    const parsed = JSON.parse(candidate);
    const base = {
      raw: text,
      json_extracted: candidate !== rawTrimmed,
      ...(warnings.length > 0 ? { parse_warnings: warnings } : {})
    };

    if (parsed?.kind === 'tool_calls' && Array.isArray(parsed.tool_calls)) {
      return {
        kind: 'tool_calls',
        tool_calls: parsed.tool_calls.map((call, index) => ({
          id: typeof call.id === 'string' && call.id ? call.id : `call_${Date.now()}_${index}`,
          name: call.name,
          arguments: call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments : {}
        })),
        ...base
      };
    }

    if (parsed?.kind === 'final') {
      return {
        kind: 'final',
        content: String(parsed.content ?? ''),
        ...base
      };
    }

    return {
      kind: 'final',
      content: String(parsed.content ?? text ?? '').trim(),
      raw: text,
      parse_error: 'Unknown JSON envelope kind'
    };
  } catch (error) {
    return { kind: 'final', content: String(text ?? '').trim(), raw: text, parse_error: error.message };
  }
}

export function isValidEnvelope(envelope) {
  if (!envelope || envelope.parse_error) return false;
  if (envelope.kind === 'final') return typeof envelope.content === 'string';
  if (envelope.kind === 'tool_calls') {
    return Array.isArray(envelope.tool_calls)
      && envelope.tool_calls.every((call) => typeof call?.name === 'string' && call.name.length > 0 && call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments));
  }
  return false;
}

export function envelopeToResponses(body, envelope, browserService) {
  const now = Math.floor(Date.now() / 1000);
  const id = `resp_${cryptoRandom()}`;
  const model = body?.model ?? browserService.localModelId;

  const output = envelope.kind === 'tool_calls'
    ? envelope.tool_calls.map((call, index) => ({
        type: 'function_call',
        id: `fc_${cryptoRandom()}`,
        call_id: call.id || `call_${index}`,
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
        status: 'completed'
      }))
    : [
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

  return {
    id,
    object: 'response',
    created_at: now,
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: body?.max_output_tokens ?? null,
    model,
    output,
    output_text: envelope.kind === 'final' ? envelope.content ?? '' : '',
    parallel_tool_calls: true,
    previous_response_id: body?.previous_response_id ?? null,
    reasoning: body?.reasoning ?? null,
    store: false,
    temperature: body?.temperature ?? null,
    text: body?.text ?? null,
    tool_choice: body?.tool_choice ?? 'auto',
    tools: body?.tools ?? [],
    top_p: body?.top_p ?? null,
    truncation: body?.truncation ?? 'disabled',
    usage: null,
    user: body?.user ?? null,
    metadata: {
      backend: browserService.backend,
      envelope_parse_error: envelope.parse_error ?? null,
      envelope_parse_warnings: envelope.parse_warnings ?? null,
      envelope_json_extracted: envelope.json_extracted ?? false
    }
  };
}

export function envelopeToChatCompletion(body, envelope, browserService) {
  const now = Math.floor(Date.now() / 1000);
  const model = body?.model ?? browserService.localModelId;

  const message = envelope.kind === 'tool_calls'
    ? {
        role: 'assistant',
        content: null,
        tool_calls: envelope.tool_calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {})
          }
        }))
      }
    : { role: 'assistant', content: envelope.content ?? '' };

  return {
    id: `chatcmpl_${cryptoRandom()}`,
    object: 'chat.completion',
    created: now,
    model,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: envelope.kind === 'tool_calls' ? 'tool_calls' : 'stop'
      }
    ],
    usage: null,
    system_fingerprint: browserService.backend
  };
}

function cryptoRandom() {
  return globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? `${Date.now()}${Math.random().toString(16).slice(2)}`;
}
