import { envelopeToResponses } from './envelope.js';

function writeSse(res, payload, eventName = null) {
  if (eventName) res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function writeDone(res) {
  res.write('data: [DONE]\n\n');
  res.end();
}

function cryptoRandom() {
  return globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? `${Date.now()}${Math.random().toString(16).slice(2)}`;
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

function chatStreamContext(body, browserService) {
  return {
    id: `chatcmpl_${cryptoRandom()}`,
    now: Math.floor(Date.now() / 1000),
    model: body?.model ?? browserService.localModelId,
    browserService
  };
}

function toolCallDelta(call, index) {
  return {
    tool_calls: [
      {
        index,
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {})
        }
      }
    ]
  };
}

function streamChatToolCalls(envelope, res, context) {
  envelope.tool_calls.forEach((call, index) => {
    writeChatChunk(res, context, toolCallDelta(call, index));
  });
  writeChatChunk(res, context, {}, 'tool_calls');
}

function streamChatFinal(envelope, res, context) {
  const content = envelope.content ?? '';
  if (content.length > 0) writeChatChunk(res, context, { content });
  writeChatChunk(res, context, {}, 'stop');
}

export function streamChatCompletion(body, envelope, browserService, res) {
  const context = chatStreamContext(body, browserService);
  startSse(res);
  writeChatChunk(res, context, { role: 'assistant' });

  if (envelope.kind === 'tool_calls') {
    streamChatToolCalls(envelope, res, context);
  } else {
    streamChatFinal(envelope, res, context);
  }

  writeDone(res);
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

function writeOutputItemAdded(res, item) {
  writeResponseEvent(res, 'response.output_item.added', {
    output_index: 0,
    item
  });
}

function writeOutputItemDone(res, item) {
  writeResponseEvent(res, 'response.output_item.done', {
    output_index: 0,
    item
  });
}

function firstMessageContent(item) {
  return item.content?.[0] ?? { type: 'output_text', text: '', annotations: [] };
}

function writeMessagePartAdded(res, item, content) {
  writeResponseEvent(res, 'response.content_part.added', {
    item_id: item.id,
    output_index: 0,
    content_index: 0,
    part: content
  });
}

function writeTextDelta(res, item, text) {
  if (text.length === 0) return;
  writeResponseEvent(res, 'response.output_text.delta', {
    item_id: item.id,
    output_index: 0,
    content_index: 0,
    delta: text
  });
}

function writeMessageDoneEvents(res, item, content, text) {
  writeResponseEvent(res, 'response.output_text.done', {
    item_id: item.id,
    output_index: 0,
    content_index: 0,
    text
  });
  writeResponseEvent(res, 'response.content_part.done', {
    item_id: item.id,
    output_index: 0,
    content_index: 0,
    part: content
  });
}

function writeMessageEvents(res, item) {
  const content = firstMessageContent(item);
  const text = content.text ?? '';
  writeMessagePartAdded(res, item, content);
  writeTextDelta(res, item, text);
  writeMessageDoneEvents(res, item, content, text);
}

function writeFunctionCallEvents(res, item) {
  const argumentsJson = item.arguments ?? '{}';
  writeResponseEvent(res, 'response.function_call_arguments.delta', {
    item_id: item.id,
    output_index: 0,
    delta: argumentsJson
  });
  writeResponseEvent(res, 'response.function_call_arguments.done', {
    item_id: item.id,
    output_index: 0,
    arguments: argumentsJson
  });
}

function writeOutputItemEvents(res, item) {
  writeOutputItemAdded(res, item);
  if (item.type === 'message') writeMessageEvents(res, item);
  if (item.type === 'function_call') writeFunctionCallEvents(res, item);
  writeOutputItemDone(res, item);
}

export function streamResponsesObject(response, _browserService, res) {
  startSse(res);
  writeSse(res, response, 'response.created');
  for (const item of response.output ?? []) writeOutputItemEvents(res, item);
  writeSse(res, response, 'response.completed');
  writeDone(res);
}
