import { envelopeToResponses } from './envelope.js';

function writeSse(res, payload, eventName = null) {
  if (eventName) res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function writeDone(res) {
  res.write('data: [DONE]\n\n');
  res.end();
}

export function streamChatCompletion(body, envelope, browserService, res) {
  const now = Math.floor(Date.now() / 1000);
  const model = body?.model ?? browserService.localModelId;
  const id = `chatcmpl_${cryptoRandom()}`;

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  writeSse(res, {
    id,
    object: 'chat.completion.chunk',
    created: now,
    model,
    choices: [
      {
        index: 0,
        delta: { role: 'assistant' },
        finish_reason: null
      }
    ],
    system_fingerprint: browserService.backend
  });

  if (envelope.kind === 'tool_calls') {
    envelope.tool_calls.forEach((call, index) => {
      writeSse(res, {
        id,
        object: 'chat.completion.chunk',
        created: now,
        model,
        choices: [
          {
            index: 0,
            delta: {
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
            },
            finish_reason: null
          }
        ],
        system_fingerprint: browserService.backend
      });
    });

    writeSse(res, {
      id,
      object: 'chat.completion.chunk',
      created: now,
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: 'tool_calls'
        }
      ],
      system_fingerprint: browserService.backend
    });
    writeDone(res);
    return;
  }

  const content = envelope.content ?? '';
  if (content.length > 0) {
    writeSse(res, {
      id,
      object: 'chat.completion.chunk',
      created: now,
      model,
      choices: [
        {
          index: 0,
          delta: { content },
          finish_reason: null
        }
      ],
      system_fingerprint: browserService.backend
    });
  }

  writeSse(res, {
    id,
    object: 'chat.completion.chunk',
    created: now,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'stop'
      }
    ],
    system_fingerprint: browserService.backend
  });
  writeDone(res);
}

export function streamResponses(body, envelope, browserService, res) {
  const response = envelopeToResponses(body, envelope, browserService);
  streamResponsesObject(response, browserService, res);
}

export function streamResponsesObject(response, browserService, res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  writeSse(res, response, 'response.created');

  for (const item of response.output ?? []) {
    writeSse(res, {
      type: 'response.output_item.added',
      output_index: 0,
      item
    }, 'response.output_item.added');

    if (item.type === 'message') {
      const content = item.content?.[0] ?? { type: 'output_text', text: '', annotations: [] };
      writeSse(res, {
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part: content
      }, 'response.content_part.added');

      const text = content.text ?? '';
      if (text.length > 0) {
        writeSse(res, {
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: text
        }, 'response.output_text.delta');
      }

      writeSse(res, {
        type: 'response.output_text.done',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        text
      }, 'response.output_text.done');

      writeSse(res, {
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part: content
      }, 'response.content_part.done');
    }

    if (item.type === 'function_call') {
      const argumentsJson = item.arguments ?? '{}';
      writeSse(res, {
        type: 'response.function_call_arguments.delta',
        item_id: item.id,
        output_index: 0,
        delta: argumentsJson
      }, 'response.function_call_arguments.delta');

      writeSse(res, {
        type: 'response.function_call_arguments.done',
        item_id: item.id,
        output_index: 0,
        arguments: argumentsJson
      }, 'response.function_call_arguments.done');
    }

    writeSse(res, {
      type: 'response.output_item.done',
      output_index: 0,
      item
    }, 'response.output_item.done');
  }

  writeSse(res, response, 'response.completed');
  writeDone(res);
}

function cryptoRandom() {
  return globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? `${Date.now()}${Math.random().toString(16).slice(2)}`;
}
