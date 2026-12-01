import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { fingerprint } from './context-engine.js';

const sharedAjv = addFormats(new Ajv({ strict: false, validateFormats: true }));
const compiledValidators = new Map();
const MAX_CACHED_VALIDATORS = 500;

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

function responsesCustomTool(name, source) {
  return {
    type: 'custom',
    name,
    description: source.description ?? '',
    format: source.format ?? null,
    parameters: normalizeJsonSchema(source.parameters)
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

function expandNamespaceTool(tool, normalizer) {
  const list = Array.isArray(tool?.tools) ? tool.tools : [];
  return list.flatMap(sub => normalizer(sub, tool.name));
}

function namespacedToolName(rawName, namespace) {
  return namespace && namespace !== 'functions' ? `${namespace}.${rawName}` : rawName;
}

function normalizeResponsesFunction(normalized, namespace) {
  const source = normalized.name ? normalized : (normalized.function ?? normalized);
  if (!source.name) return [normalized];
  return [responsesFunctionTool(namespacedToolName(source.name, namespace), source)];
}

function normalizeResponsesTool(tool, namespace = null) {
  const normalized = safeObject(tool);
  if (normalized.type === 'namespace') return expandNamespaceTool(normalized, normalizeResponsesTool);
  if (normalized.type === 'custom' && normalized.name) return [responsesCustomTool(normalized.name, normalized)];
  if (normalized.type !== 'function') return [normalized];
  return normalizeResponsesFunction(normalized, namespace);
}

function normalizeChatTool(tool, namespace = null) {
  const normalized = safeObject(tool);
  if (normalized.type === 'namespace') return expandNamespaceTool(normalized, normalizeChatTool);
  if (normalized.type !== 'function') return [normalized];
  const source = normalized.function?.name ? normalized.function : normalized;
  if (!source.name) return [normalized];
  return [chatFunctionTool(namespacedToolName(source.name, namespace), source)];
}

function rawInputAdditionalTools(body) {
  if (!Array.isArray(body?.input)) return [];
  return body.input
    .filter(item => item?.type === 'additional_tools' && Array.isArray(item.tools))
    .flatMap(item => item.tools);
}

export function normalizeResponsesTools(body) {
  const top = Array.isArray(body?.tools) ? body.tools : [];
  const additional = rawInputAdditionalTools(body);
  return [...top, ...additional].flatMap(t => normalizeResponsesTool(t));
}

export function normalizeChatTools(body) {
  if (!Array.isArray(body?.tools)) return [];
  return body.tools.flatMap(t => normalizeChatTool(t));
}

export function customToolNamesFromResponses(body) {
  return new Set(
    normalizeResponsesTools(body)
      .filter(tool => tool?.type === 'custom' && typeof tool.name === 'string' && tool.name.length > 0)
      .map(tool => tool.name)
  );
}

export function toolNamesFromResponses(body) {
  return normalizeResponsesTools(body)
    .filter(tool => (tool?.type === 'function' || tool?.type === 'custom') && typeof tool.name === 'string' && tool.name.length > 0)
    .map(tool => tool.name);
}

export function toolNamesFromChat(body) {
  return normalizeChatTools(body)
    .filter(tool => tool?.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name.length > 0)
    .map(tool => tool.function.name);
}

export function validateEnvelopeToolCalls(envelope, allowedToolNames) {
  if (envelope?.kind !== 'tool_calls') return;
  const allowed = new Set(allowedToolNames ?? []);
  const unknown = envelope.tool_calls.filter(call => !allowed.has(call.name));

  if (unknown.length > 0) {
    const error = new Error(`Browser service requested tool(s) that were not present in this request: ${unknown.map(call => call.name).join(', ')}`);
    error.status = 502;
    error.code = 'unknown_browser_tool_call';
    throw error;
  }
}

function functionName(tool) {
  return tool?.name ?? tool?.function?.name;
}

function choiceNames(choice) {
  if (choice?.type === 'function') return [functionName(choice)];
  if (choice?.type === 'allowed_tools') {
    return (choice.tools ?? []).filter(tool => tool?.type === 'function' || tool?.type === 'custom').map(functionName);
  }
  return null;
}

function invalidTool(message, status = 502) {
  return Object.assign(new Error(message), { status, code: 'invalid_tool_call' });
}

function toolChoiceMode(choice) {
  if (typeof choice === 'string') return choice;
  if (choice?.type === 'function') return 'required';
  return choice?.mode;
}

function validateToolCount(calls, body) {
  const mode = toolChoiceMode(body.tool_choice);
  if (!calls.length && mode === 'required') throw invalidTool('A tool call was required.');
  if (calls.length && mode === 'none') throw invalidTool('Tool calls were disabled.');
  if (calls.length > 1 && body.parallel_tool_calls === false) throw invalidTool('Parallel tool calls were disabled.');
}

function compileSchemaValidator(schema) {
  const key = fingerprint(schema);
  const cached = compiledValidators.get(key);
  if (cached) return cached;
  let validate;
  try {
    validate = sharedAjv.compile(schema);
  } catch {
    throw invalidTool('The requested tool uses an invalid or unsupported JSON Schema.', 400);
  }
  if (compiledValidators.size >= MAX_CACHED_VALIDATORS) {
    const oldest = compiledValidators.keys().next().value;
    compiledValidators.delete(oldest);
  }
  compiledValidators.set(key, validate);
  return validate;
}

function assertToolArguments(tool, call) {
  const validate = compileSchemaValidator(tool.parameters);
  if (validate(call.arguments)) return;
  const detail = sharedAjv.errorsText(validate.errors, { separator: '; ' });
  throw invalidTool(`Tool arguments for "${call.name}" did not match the current tool schema: ${detail}`);
}

function currentCallableTools(body, api) {
  if (api === 'chat') return normalizeChatTools(body).filter(tool => tool.type === 'function').map(tool => tool.function);
  return normalizeResponsesTools(body).filter(tool => tool.type === 'function' || tool.type === 'custom');
}

export function validateToolDefinitions(body, api) {
  const tools = currentCallableTools(body, api);
  for (const tool of tools) {
    if (tool.parameters) compileSchemaValidator(tool.parameters);
  }
}

function validateSingleCall({ call, seen, allowed, tools }) {
  if (seen.has(call.id)) throw invalidTool('Duplicate tool call ID.');
  seen.add(call.id);
  if (allowed && !allowed.includes(call.name)) throw invalidTool(`Tool call "${call.name}" was disallowed by tool_choice.`);
  const candidates = tools.filter(tool => tool?.name === call.name);
  if (candidates.length !== 1) throw invalidTool('Tool definition is ambiguous.', 400);
  assertToolArguments(candidates[0], call);
}

export function validateRequestTools(envelope, body, api) {
  const calls = envelope.kind === 'tool_calls' ? envelope.tool_calls : [];
  validateToolCount(calls, body);
  if (!calls.length) return;
  const tools = currentCallableTools(body, api);
  validateEnvelopeToolCalls(envelope, tools.map(tool => tool?.name));
  const allowed = choiceNames(body.tool_choice);
  const seen = new Set();
  for (const call of calls) {
    validateSingleCall({ call, seen, allowed, tools });
  }
}
