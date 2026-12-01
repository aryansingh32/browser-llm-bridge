import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { config } from './config.js';
import { buildModelList, buildOllamaTags, mapModel } from './adapters.js';
import { requireLocalAuth, errorHandler } from './middleware.js';
import { streamChatObject, streamResponsesObject } from './streaming.js';
import { getActiveBrowserService } from './services/index.js';
import { responseStoreStats } from './response-store.js';
import { db, stateHealth } from './state-db.js';
import { stateRoutes } from './state-routes.js';
import { infer } from './inference.js';
import { buildTelemetryReport } from './metrics.js';
import { sessionScope } from './session-manager.js';

export const app = express();
export const browserService = await getActiveBrowserService();

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '20mb' }));
if (config.LOG_FORMAT !== 'none') app.use(morgan(config.LOG_FORMAT));

app.get('/healthz', async (_req, res, next) => {
  try {
    const state = await stateHealth();
    const ready = !state.enabled || state.ready;
    res.status(ready ? 200 : 503).json({
      ok: ready,
      model: browserService.localModelId,
      backend: browserService.backend,
      service: { id: browserService.id, name: browserService.displayName, base_url: browserService.baseUrl },
      chrome_debug_url: config.chromeDebugUrl,
      response_store: db ? { type: 'postgres' } : await responseStoreStats(),
      state,
      browser: await browserService.health()
    });
  } catch (error) {
    next(error);
  }
});

app.use('/v1', requireLocalAuth);
app.use('/admin', requireLocalAuth);

app.get('/v1/models', (_req, res) => {
  res.json(buildModelList(browserService));
});

function sendInferenceResponse(_api, body, response, res) {
  if (!body.stream) return res.json(response);
  if (response?.object === 'chat.completion') return streamChatObject(response, res);
  if (response?.object === 'response' || response?.object === 'response.compaction') {
    return streamResponsesObject(response, browserService, res);
  }
  return res.json(response);
}

function inferenceRoute(api) {
  return async (req, res, next) => {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    try {
      const body = { ...(req.body ?? {}), model: mapModel(req.body?.model, browserService) };
      const { response } = await infer({ body, api, service: browserService, signal: controller.signal }, req, res);
      if (controller.signal.aborted) return;
      sendInferenceResponse(api, body, response, res);
    } catch (error) {
      if (!controller.signal.aborted) next(error);
    } finally {
      res.off('close', disconnect);
    }
  };
}

app.post('/v1/responses', inferenceRoute('responses'));
app.post('/v1/responses/compact', inferenceRoute('compact'));
app.post('/v1/chat/completions', inferenceRoute('chat'));
app.use('/admin/state', stateRoutes);

app.get('/admin/metrics', async (req, res, next) => {
  try {
    res.json(await buildTelemetryReport({ scopeHash: sessionScope(req), browserHealth: await browserService.health() }));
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

export function startServer() {
  return app.listen(config.PORT, config.HOST, () => {
    console.log(`browser-llm-bridge listening on http://${config.HOST}:${config.PORT}`);
    console.log(`local model: ${browserService.localModelId} -> ${browserService.displayName} browser backend at ${browserService.baseUrl}`);
    console.log(`Chrome CDP endpoint: ${config.chromeDebugUrl}`);
    console.log(`browser max concurrency: ${config.BROWSER_MAX_CONCURRENCY}`);
  });
}

const isMainModule = process.argv[1]
  && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMainModule) startServer();
