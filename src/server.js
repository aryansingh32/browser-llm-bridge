import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { config } from './config.js';
import { buildModelList, buildOllamaTags, mapModel } from './adapters.js';
import { requireLocalAuth, errorHandler } from './middleware.js';
import { buildChatCompletionsBrowserPrompt, buildResponsesBrowserPrompt } from './prompt-builder.js';
import { envelopeToChatCompletion, envelopeToResponses } from './envelope.js';
import { streamChatCompletion, streamResponsesObject } from './streaming.js';
import { assertEnvelopeUsesOnlyRequestTools, toolNamesFromChat, toolNamesFromResponses } from './tools.js';
import { getActiveBrowserService } from './services/index.js';
import { browserSessionLogInfo, registerResponseSession, resolveBrowserSession, sessionRouterStats } from './session-router.js';

const app = express();
const browserService = await getActiveBrowserService();

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '20mb' }));
if (config.LOG_FORMAT !== 'none') app.use(morgan(config.LOG_FORMAT));

function logBrowserSessionRouting(req, endpoint, body, browserSession) {
  if (!config.LOG_SESSION_ROUTING) return;

  const info = browserSessionLogInfo(browserSession);
  const parts = [
    `[browser-session] ${req.method} ${endpoint}`,
    `configured=${info.configured_mode}`,
    `effective=${info.effective_mode}`,
    `source=${info.session_source}`,
    `fallback=${info.fallback}`,
    `reason=${info.fallback_reason ?? 'none'}`,
    `session_key_hash=${info.session_key_hash ?? 'none'}`,
    `previous_response_id_hash=${info.previous_response_id_hash ?? 'none'}`,
    `previous_response_id_known=${info.previous_response_id_known ?? 'n/a'}`,
    `model=${body?.model ?? 'none'}`,
    `stream=${Boolean(body?.stream)}`
  ];

  console.info(parts.join(' '));
}


app.get('/healthz', async (_req, res) => {
  res.json({
    ok: true,
    model: browserService.localModelId,
    backend: browserService.backend,
    service: {
      id: browserService.id,
      name: browserService.displayName,
      base_url: browserService.baseUrl
    },
    chrome_debug_url: config.chromeDebugUrl,
    browser_session_routing: sessionRouterStats(),
    browser: await browserService.health()
  });
});

app.use('/v1', requireLocalAuth);
app.use('/admin', requireLocalAuth);

app.get('/v1/models', (_req, res) => {
  res.json(buildModelList(browserService));
});

app.post('/v1/responses', async (req, res, next) => {
  try {
    const body = { ...(req.body ?? {}), model: mapModel(req.body?.model, browserService) };
    const browserSession = resolveBrowserSession(req, body);
    logBrowserSessionRouting(req, '/v1/responses', body, browserSession);
    const prompt = await buildResponsesBrowserPrompt(body, browserService);
    const envelope = await browserService.sendPrompt(prompt, { browserSession });
    assertEnvelopeUsesOnlyRequestTools(envelope, toolNamesFromResponses(body));
    const response = envelopeToResponses(body, envelope, browserService);
    registerResponseSession(response.id, browserSession);

    if (body.stream) {
      streamResponsesObject(response, browserService, res);
      return;
    }

    res.json(response);
  } catch (error) {
    next(error);
  }
});

app.post('/v1/responses/compact', async (req, res, next) => {
  try {
    const body = { ...(req.body ?? {}), model: mapModel(req.body?.model, browserService) };
    const compactPrompt = [
      'Compact the following coding-agent conversation state for continued work.',
      'Return a concise but complete summary preserving goals, constraints, files changed, decisions, open tool results, and next steps.',
      'Use the required JSON envelope with kind=final.',
      '',
      JSON.stringify(body, null, 2)
    ].join('\n');
    const browserSession = resolveBrowserSession(req, body);
    logBrowserSessionRouting(req, '/v1/responses/compact', body, browserSession);
    const envelope = await browserService.sendPrompt(compactPrompt, { browserSession });
    const response = envelopeToResponses(body, envelope, browserService);
    registerResponseSession(response.id, browserSession);
    res.json(response);
  } catch (error) {
    next(error);
  }
});

app.post('/v1/chat/completions', async (req, res, next) => {
  try {
    const body = { ...(req.body ?? {}), model: mapModel(req.body?.model, browserService) };

    const browserSession = resolveBrowserSession(req, body);
    logBrowserSessionRouting(req, '/v1/chat/completions', body, browserSession);
    const prompt = await buildChatCompletionsBrowserPrompt(body, browserService);
    const envelope = await browserService.sendPrompt(prompt, { browserSession });
    assertEnvelopeUsesOnlyRequestTools(envelope, toolNamesFromChat(body));

    if (body.stream) {
      streamChatCompletion(body, envelope, browserService, res);
      return;
    }

    res.json(envelopeToChatCompletion(body, envelope, browserService));
  } catch (error) {
    next(error);
  }
});

app.post('/admin/reset-browser-session', async (_req, res, next) => {
  try {
    await browserService.resetSession();
    res.json({ ok: true, service: browserService.id });
  } catch (error) {
    next(error);
  }
});

// Minimal Ollama tag compatibility for clients that probe localhost:11434.
app.get('/api/tags', requireLocalAuth, (_req, res) => {
  res.json(buildOllamaTags(browserService));
});

app.use(errorHandler);

app.listen(config.PORT, config.HOST, () => {
  console.log(`browser-llm-bridge listening on http://${config.HOST}:${config.PORT}`);
  console.log(`local model: ${browserService.localModelId} -> ${browserService.displayName} browser backend at ${browserService.baseUrl}`);
  console.log(`Chrome CDP endpoint: ${config.chromeDebugUrl}`);
});
