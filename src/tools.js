function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeJsonSchema(schema) {
  const objectSchema = safeObject(schema);
  if (Object.keys(objectSchema).length > 0) return objectSchema;
  return { type: 'object', properties: {} };
}

export function normalizeResponsesTools(body) {
  if (!Array.isArray(body?.tools)) return [];

  return body.tools.map((tool) => {
    const normalized = safeObject(tool);

    // OpenAI Responses API function tool shape:
    // { type: 'function', name, description, parameters, strict }
    if (normalized.type === 'function' && normalized.name) {
      return {
        type: 'function',
        name: normalized.name,
        description: normalized.description ?? '',
        parameters: normalizeJsonSchema(normalized.parameters),
        strict: normalized.strict ?? undefined
      };
    }

    // Chat Completions tool shape sometimes forwarded through a Responses endpoint:
    // { type: 'function', function: { name, description, parameters } }
    if (normalized.type === 'function' && normalized.function?.name) {
      return {
        type: 'function',
        name: normalized.function.name,
        description: normalized.function.description ?? '',
        parameters: normalizeJsonSchema(normalized.function.parameters),
        strict: normalized.function.strict ?? undefined
      };
    }

    return normalized;
  });
}

export function normalizeChatTools(body) {
  if (!Array.isArray(body?.tools)) return [];

  return body.tools.map((tool) => {
    const normalized = safeObject(tool);

    // OpenAI Chat Completions tool shape:
    // { type: 'function', function: { name, description, parameters } }
    if (normalized.type === 'function' && normalized.function?.name) {
      return {
        type: 'function',
        function: {
          name: normalized.function.name,
          description: normalized.function.description ?? '',
          parameters: normalizeJsonSchema(normalized.function.parameters),
          strict: normalized.function.strict ?? undefined
        }
      };
    }

    // Responses-style function tools are normalized into Chat-style function tools.
    if (normalized.type === 'function' && normalized.name) {
      return {
        type: 'function',
        function: {
          name: normalized.name,
          description: normalized.description ?? '',
          parameters: normalizeJsonSchema(normalized.parameters),
          strict: normalized.strict ?? undefined
        }
      };
    }

    return normalized;
  });
}

export function toolNamesFromResponses(body) {
  return normalizeResponsesTools(body)
    .filter((tool) => tool?.type === 'function' && typeof tool.name === 'string' && tool.name.length > 0)
    .map((tool) => tool.name);
}

export function toolNamesFromChat(body) {
  return normalizeChatTools(body)
    .filter((tool) => tool?.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name.length > 0)
    .map((tool) => tool.function.name);
}

export function assertEnvelopeUsesOnlyRequestTools(envelope, allowedToolNames) {
  if (envelope?.kind !== 'tool_calls') return;

  const allowed = new Set(allowedToolNames);
  const invalid = envelope.tool_calls
    .map((call) => call?.name)
    .filter((name) => typeof name !== 'string' || !allowed.has(name));

  if (invalid.length === 0) return;

  const uniqueInvalid = [...new Set(invalid.map((name) => String(name)))]
    .filter(Boolean)
    .join(', ');
  const uniqueAllowed = [...allowed].join(', ') || '(no tools supplied in this request)';

  const error = new Error(`Browser service requested tool(s) not present in the current REST request: ${uniqueInvalid}. Allowed tools: ${uniqueAllowed}`);
  error.status = 502;
  error.code = 'invalid_browser_tool_call';
  throw error;
}
