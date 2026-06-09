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

function requestControlFields(body) {
  return {
    tool_choice: body?.tool_choice ?? 'auto',
    parallel_tool_calls: body?.parallel_tool_calls ?? true,
    temperature: body?.temperature ?? null,
    top_p: body?.top_p ?? null,
    max_output_tokens: body?.max_output_tokens ?? body?.max_tokens ?? null,
    reasoning: body?.reasoning ?? null,
    response_format: body?.response_format ?? body?.text?.format ?? null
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

export async function buildResponsesBrowserPrompt(body, browserService) {
  const browserProtocol = await getBrowserProtocolInstructions();
  const requestId = crypto.randomUUID();
  const tools = normalizeResponsesTools(body);
  const input = normalizeResponsesInput(body);

  return [
    `Request id: ${requestId}`,
    '',
    browserProtocol,
    '',
    'You are handling an OpenAI Responses-compatible request from a local coding-agent harness through the configured browser service.',
    '',
    body?.instructions ? `Instructions supplied by the harness for this request:\n${body.instructions}` : 'No separate instructions field was supplied for this request.',
    '',
    toolSourceNotice(),
    '',
    responseFormatInstructions(),
    '',
    `Configured browser service: ${browserService.displayName} (${browserService.id})`,
    `Model alias requested by client: ${body?.model ?? browserService.localModelId}`,
    `Request control fields:\n${stringify(requestControlFields(body))}`,
    `Available tools from the current REST request:\n${stringify(tools)}`,
    '',
    `Conversation/input payload supplied by the harness:\n${stringify(input)}`,
    '',
    'Return the next assistant step now, using exactly one JSON envelope.'
  ].filter(Boolean).join('\n');
}

export async function buildChatCompletionsBrowserPrompt(body, browserService) {
  const browserProtocol = await getBrowserProtocolInstructions();
  const requestId = crypto.randomUUID();
  const tools = normalizeChatTools(body);
  const messages = normalizeChatInput(body);

  return [
    `Request id: ${requestId}`,
    '',
    browserProtocol,
    '',
    'You are handling an OpenAI Chat Completions-compatible request from a local coding-agent harness through the configured browser service.',
    '',
    'System/developer/user/tool messages supplied by the harness are included verbatim in the messages payload below. Treat those messages as the task-specific authority for this turn.',
    '',
    toolSourceNotice(),
    '',
    responseFormatInstructions(),
    '',
    `Configured browser service: ${browserService.displayName} (${browserService.id})`,
    `Model alias requested by client: ${body?.model ?? browserService.localModelId}`,
    `Request control fields:\n${stringify(requestControlFields(body))}`,
    `Available tools from the current REST request:\n${stringify(tools)}`,
    '',
    `Conversation/messages payload supplied by the harness:\n${stringify(messages)}`,
    '',
    'Return the next assistant step now, using exactly one JSON envelope.'
  ].filter(Boolean).join('\n');
}
