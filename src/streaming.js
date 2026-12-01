import { envelopeToChatCompletion, envelopeToResponses } from './envelope.js';

function writeSse(res, payload, eventName = null) {
  if (eventName) res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function writeDone(res) {
  res.write('data: [DONE]\n\n');
  res.end();
}

function startSse(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
}

function chatChunk({ id, now, model, browserService, delta, finishReason = null }) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: now,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason
      }
    ],
    system_fingerprint: browserService.backend
  };
}

function writeChatChunk(res, context, delta, finishReason = null) {
  writeSse(res, chatChunk({ ...context, delta, finishReason }));
}

export function streamChatCompletion(body, envelope, browserService, res) {
  streamChatObject(envelopeToChatCompletion(body, envelope, browserService), res);
}

export function streamResponses(body, envelope, browserService, res) {
  const response = envelopeToResponses(body, envelope, browserService);
  streamResponsesObject(response, browserService, res);
}

function responseEvent(type, payload) {
  return { type, ...payload };
}

function writeResponseEvent(res, type, payload) {
  writeSse(res, responseEvent(type, payload), type);
}

function writeOutputItemAdded(res, item, outputIndex) {
  writeResponseEvent(res, 'response.output_item.added', {
    output_index: outputIndex,
    item
  });
}

function writeOutputItemDone(res, item, outputIndex) {
  writeResponseEvent(res, 'response.output_item.done', {
    output_index: outputIndex,
    item
  });
}

function firstMessageContent(item) {
  const first = Array.isArray(item.content) ? item.content[0] : null;
  if (first) return first;
  if (typeof item.content === 'string') return { type: 'output_text', text: item.content, annotations: [] };
  return { type: 'output_text', text: '', annotations: [] };
}

function writeMessageEvents(res, item, outputIndex) {
  const content = firstMessageContent(item);
  const text = content.text ?? '';
  const location = { item_id: item.id, output_index: outputIndex, content_index: 0 };

  writeResponseEvent(res, 'response.content_part.added', { ...location, part: content });
  if (text.length > 0) {
    writeResponseEvent(res, 'response.output_text.delta', { ...location, delta: text });
  }
  writeResponseEvent(res, 'response.output_text.done', { ...location, text });
  writeResponseEvent(res, 'response.content_part.done', { ...location, part: content });
}

function writeFunctionCallEvents(res, item, outputIndex) {
  const argumentsJson = item.arguments ?? '{}';
  writeResponseEvent(res, 'response.function_call_arguments.delta', {
    item_id: item.id,
    output_index: outputIndex,
    delta: argumentsJson
  });
  writeResponseEvent(res, 'response.function_call_arguments.done', {
    item_id: item.id,
    output_index: outputIndex,
    arguments: argumentsJson
  });
}

function writeCustomToolCallEvents(res, item, outputIndex) {
  const inputText = item.input ?? '';
  writeResponseEvent(res, 'response.custom_tool_call_input.delta', {
    item_id: item.id,
    output_index: outputIndex,
    delta: inputText
  });
  writeResponseEvent(res, 'response.custom_tool_call_input.done', {
    item_id: item.id,
    output_index: outputIndex,
    input: inputText
  });
}

function writeOutputItemEvents(res, item, outputIndex) {
  writeOutputItemAdded(res, item, outputIndex);
  if (item.type === 'message') writeMessageEvents(res, item, outputIndex);
  if (item.type === 'function_call') writeFunctionCallEvents(res, item, outputIndex);
  if (item.type === 'custom_tool_call') writeCustomToolCallEvents(res, item, outputIndex);
  writeOutputItemDone(res, item, outputIndex);
}

export function streamResponsesObject(response, _browserService, res) {
  startSse(res);
  writeResponseEvent(res, 'response.created', {
    response: { ...response, status: 'in_progress', output: [], output_text: '', tools: [] }
  });
  (response.output ?? []).forEach((item, outputIndex) => writeOutputItemEvents(res, item, outputIndex));
  writeResponseEvent(res, 'response.completed', { response });
  writeDone(res);
}

export function streamChatObject(response, res) {
  const { id, created: now, model, system_fingerprint: backend } = response;
  const context = { id, now, model, browserService: { backend } };
  const [{ message, finish_reason: finishReason }] = response.choices;
  startSse(res);
  writeChatChunk(res, context, { role: message.role });
  message.tool_calls?.forEach((call, index) => writeChatChunk(res, context, { tool_calls: [{ ...call, index }] }));
  if (message.content) writeChatChunk(res, context, { content: message.content });
  writeChatChunk(res, context, {}, finishReason);
  writeDone(res);
}
