import crypto from 'node:crypto';
import { getBrowserProtocolInstructions } from './instructions.js';
import { normalizeChatTools, normalizeResponsesTools } from './tools.js';

function stringify(value) {
  return JSON.stringify(value, null, 2);
}

function normalizeResponsesInput(body) {
  if (body?.input !== undefined) return body.input;
  if (Array.isArray(body?.messages)) return body.messages;
  return body ?? {};
}

function normalizeChatInput(body) {
  return Array.isArray(body?.messages) ? body.messages : [];
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        if (typeof part?.content === 'string') return part.content;
        return stringify(part);
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === undefined || content === null) return '';
  return stringify(content);
}

function normalizeInstructionRole(role) {
  const normalized = String(role ?? '').toLowerCase();
  return normalized === 'system' || normalized === 'developer' ? normalized : null;
}

function extractChatHarnessInstructions(messages) {
  return messages
    .map((message, index) => {
      const role = normalizeInstructionRole(message?.role);
      if (!role) return null;
      return {
        index,
        role,
        content: contentToText(message.content)
      };
    })
    .filter((entry) => entry && entry.content.trim().length > 0);
}

function extractResponsesHarnessInstructions(body, input) {
  const instructions = [];

  if (body?.instructions) {
    instructions.push({ source: 'instructions', role: 'system', content: String(body.instructions) });
  }

  if (Array.isArray(input)) {
    input.forEach((item, index) => {
      const role = normalizeInstructionRole(item?.role);
      if (!role) return;
      const content = contentToText(item.content ?? item.text ?? item.input_text);
      if (content.trim()) instructions.push({ source: `input[${index}]`, role, content });
    });
  }

  return instructions;
}

function renderHarnessInstructions(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return 'No harness system/developer instructions were supplied for this request.';
  }

  const rendered = entries.map((entry, index) => {
    const label = entry.source !== undefined
      ? `${entry.source} role=${entry.role}`
      : `message[${entry.index}] role=${entry.role}`;
    return `## Instruction ${index + 1}: ${label}\n${entry.content}`;
  }).join('\n\n');

  return [
    'Harness system/developer instructions supplied for this request:',
    'Follow these as the task-specific authority unless they conflict with the Browser LLM Bridge JSON envelope protocol above.',
    '',
    rendered
  ].join('\n');
}

function responseFormatInstructions() {
  return `Return exactly one JSON object and no Markdown fences.

Allowed response envelopes:

1. Final answer:
{
  "kind": "final",
  "content": "text to return to the coding harness"
}

2. Tool call request:
{
  "kind": "tool_calls",
  "tool_calls": [
    {
      "id": "call_<unique_id>",
      "name": "tool_name_from_current_request_tools",
      "arguments": { "arg": "value" }
    }
  ]
}

Rules:
- Output only valid JSON.
- Never wrap JSON in a code block.
- Use kind=tool_calls only for function tools explicitly listed in the current REST request.
- Tool arguments must be a JSON object matching the corresponding tool schema from the current REST request.
- If no tools are listed in the current REST request, you cannot call tools and must return kind=final.
- Do not claim you executed a tool. The local coding harness executes tools after your tool_calls envelope.
- If the current request contains tool results, reason over those results and either request another valid tool call or return kind=final.`;
}

function toolSourceNotice() {
  return `Tool source rule:
The available tools are supplied dynamically by the coding-agent harness in the current OpenAI-compatible REST request. They are not hardcoded in this proxy. Ignore any tool names or tool behavior remembered from previous browser turns unless those tools are listed again below.`;
}

function requestTraceNotice(requestId) {
  return `Request trace id: ${requestId}`;
}

function minimalPreviousRequestForPrompt(request = {}) {
  return {
    previous_response_id: valueOrFallback(request.previous_response_id, null),
    instructions: valueOrFallback(request.instructions, null),
    input: valueOrFallback(request.input, null),
    messages: valueOrFallback(request.messages, null),
    tool_names: valueOrFallback(request.tool_names, []),
    tool_choice: valueOrFallback(request.tool_choice, 'auto'),
    reasoning: valueOrFallback(request.reasoning, null),
    max_output_tokens: valueOrFallback(request.max_output_tokens, valueOrFallback(request.max_tokens, null))
  };
}

function minimalPreviousResponseForPrompt(response = {}) {
  return {
    id: valueOrFallback(response.id, null),
    output: valueOrFallback(response.output, []),
    output_text: valueOrFallback(response.output_text, ''),
    previous_response_id: valueOrFallback(response.previous_response_id, null)
  };
}

function minimalPreviousRecordForPrompt(record, index) {
  return {
    index,
    response_id: record.id,
    request: minimalPreviousRequestForPrompt(record.request),
    response: minimalPreviousResponseForPrompt(record.response)
  };
}


function renderPreviousResponsesChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) {
    return 'No persisted previous Responses state was resolved for this request.';
  }

  return [
    'Persisted previous Responses state resolved by previous_response_id:',
    'This state is provided because each browser chat is disposable. Treat it as prior conversation context supplied by the local bridge, not as browser memory.',
    stringify(chain.map(minimalPreviousRecordForPrompt))
  ].join('\n');
}

function valueOrFallback(value, fallback) {
  return value === undefined || value === null ? fallback : value;
}

function maxOutputTokens(body = {}) {
  return valueOrFallback(body.max_output_tokens, valueOrFallback(body.max_tokens, null));
}

function responseFormat(body = {}) {
  const textFormat = body.text && typeof body.text === 'object' ? body.text.format : null;
  return valueOrFallback(body.response_format, textFormat);
}

function requestControlFields(body = {}) {
  return {
    tool_choice: valueOrFallback(body.tool_choice, 'auto'),
    parallel_tool_calls: valueOrFallback(body.parallel_tool_calls, true),
    temperature: valueOrFallback(body.temperature, null),
    top_p: valueOrFallback(body.top_p, null),
    max_output_tokens: maxOutputTokens(body),
    reasoning: valueOrFallback(body.reasoning, null),
    response_format: responseFormat(body)
  };
}

export async function buildBrowserBootstrapPrompt() {
  const browserProtocol = await getBrowserProtocolInstructions();
  return [
    browserProtocol,
    '',
    responseFormatInstructions(),
    '',
    'Acknowledge with exactly this JSON object and no other text:',
    '{"kind":"final","content":"READY"}'
  ].filter(Boolean).join('\n');
}

export async function buildResponsesBrowserPrompt(body, browserService, { previousResponseChain = [] } = {}) {
  const browserProtocol = await getBrowserProtocolInstructions();
  const requestId = crypto.randomUUID();
  const tools = normalizeResponsesTools(body);
  const input = normalizeResponsesInput(body);
  const harnessInstructions = extractResponsesHarnessInstructions(body, input);

  return [
    browserProtocol,
    '',
    responseFormatInstructions(),
    '',
    renderHarnessInstructions(harnessInstructions),
    '',
    'You are handling an OpenAI Responses-compatible request from a local coding-agent harness through the configured browser service.',
    '',
    toolSourceNotice(),
    '',
    `Configured browser service: ${browserService.displayName} (${browserService.id})`,
    `Model alias requested by client: ${body?.model ?? browserService.localModelId}`,
    `Request control fields:\n${stringify(requestControlFields(body))}`,
    `Available tools from the current REST request:\n${stringify(tools)}`,
    '',
    `Conversation/input payload supplied by the harness:\n${stringify(input)}`,
    '',
    renderPreviousResponsesChain(previousResponseChain),
    '',
    requestTraceNotice(requestId),
    '',
    'Return the next assistant step now, using exactly one JSON envelope.'
  ].filter(Boolean).join('\n');
}

export async function buildChatCompletionsBrowserPrompt(body, browserService) {
  const browserProtocol = await getBrowserProtocolInstructions();
  const requestId = crypto.randomUUID();
  const tools = normalizeChatTools(body);
  const messages = normalizeChatInput(body);
  const harnessInstructions = extractChatHarnessInstructions(messages);

  return [
    browserProtocol,
    '',
    responseFormatInstructions(),
    '',
    renderHarnessInstructions(harnessInstructions),
    '',
    'You are handling an OpenAI Chat Completions-compatible request from a local coding-agent harness through the configured browser service.',
    '',
    'The full messages payload supplied by the harness is included below for conversation state, user requests, assistant history, tool calls, and tool results.',
    '',
    toolSourceNotice(),
    '',
    `Configured browser service: ${browserService.displayName} (${browserService.id})`,
    `Model alias requested by client: ${body?.model ?? browserService.localModelId}`,
    `Request control fields:\n${stringify(requestControlFields(body))}`,
    `Available tools from the current REST request:\n${stringify(tools)}`,
    '',
    `Conversation/messages payload supplied by the harness:\n${stringify(messages)}`,
    '',
    requestTraceNotice(requestId),
    '',
    'Return the next assistant step now, using exactly one JSON envelope.'
  ].filter(Boolean).join('\n');
}
