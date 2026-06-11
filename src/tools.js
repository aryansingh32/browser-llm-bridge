function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeJsonSchema(schema) {
  const objectSchema = safeObject(schema);
  if (Object.keys(objectSchema).length > 0) return objectSchema;
  return { type: 'object', properties: {} };
}

function responsesFunctionTool(name, source) {
  return {
    type: 'function',
    name,
    description: source.description ?? '',
    parameters: normalizeJsonSchema(source.parameters),
    strict: source.strict ?? undefined
  };
}

function chatFunctionTool(name, source) {
  return {
    type: 'function',
    function: {
      name,
      description: source.description ?? '',
      parameters: normalizeJsonSchema(source.parameters),
      strict: source.strict ?? undefined
    }
  };
}

function normalizeResponsesTool(tool) {
  const normalized = safeObject(tool);
  if (normalized.type !== 'function') return normalized;
  if (normalized.name) return responsesFunctionTool(normalized.name, normalized);
  if (normalized.function?.name) return responsesFunctionTool(normalized.function.name, normalized.function);
  return normalized;
}

function normalizeChatTool(tool) {
  const normalized = safeObject(tool);
  if (normalized.type !== 'function') return normalized;
  if (normalized.function?.name) return chatFunctionTool(normalized.function.name, normalized.function);
  if (normalized.name) return chatFunctionTool(normalized.name, normalized);
  return normalized;
}

export function normalizeResponsesTools(body) {
  if (!Array.isArray(body?.tools)) return [];
  return body.tools.map(normalizeResponsesTool);
}

export function normalizeChatTools(body) {
  if (!Array.isArray(body?.tools)) return [];
  return body.tools.map(normalizeChatTool);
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

export function validateEnvelopeToolCalls(envelope, allowedToolNames) {
  if (envelope?.kind !== 'tool_calls') return;
  const allowed = new Set(allowedToolNames ?? []);
  const unknown = envelope.tool_calls.filter((call) => !allowed.has(call.name));

  if (unknown.length > 0) {
    const error = new Error(`Browser service requested tool(s) that were not present in this request: ${unknown.map((call) => call.name).join(', ')}`);
    error.status = 502;
    error.code = 'unknown_browser_tool_call';
    throw error;
  }
}
