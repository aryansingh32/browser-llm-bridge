import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config } from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let adapterCache;

function normalizeServiceId(serviceId = 'chatgpt') {
  return String(serviceId || 'chatgpt').trim().toLowerCase();
}

function validateAdapter(module, fileName) {
  if (!module?.service?.id) {
    throw new Error(`Browser service adapter ${fileName} must export a service object with an id.`);
  }
  for (const method of ['health', 'resetSession', 'sendPrompt']) {
    if (typeof module[method] !== 'function') {
      throw new Error(`Browser service adapter ${module.service.id} must export ${method}().`);
    }
  }
}

async function loadBrowserServiceAdapters() {
  if (adapterCache) return adapterCache;

  const entries = await fs.readdir(__dirname, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name.endsWith('.js') && name !== 'index.js' && !name.startsWith('_'))
    .sort();

  const adapters = new Map();
  for (const fileName of files) {
    const module = await import(pathToFileURL(path.join(__dirname, fileName)).href);
    validateAdapter(module, fileName);
    const serviceId = normalizeServiceId(module.service.id);
    if (adapters.has(serviceId)) {
      throw new Error(`Duplicate browser service adapter id: ${serviceId}`);
    }
    adapters.set(serviceId, module);
  }

  if (adapters.size === 0) {
    throw new Error('No browser service adapters found under src/services.');
  }

  adapterCache = adapters;
  return adapterCache;
}

export async function listBrowserServiceDefinitions() {
  const adapters = await loadBrowserServiceAdapters();
  return [...adapters.values()].map((adapter) => ({ ...adapter.service }));
}

export async function getBrowserServiceDefinition(serviceId = 'chatgpt') {
  const adapters = await loadBrowserServiceAdapters();
  const normalized = normalizeServiceId(serviceId);
  const adapter = adapters.get(normalized);
  if (!adapter) {
    const supported = [...adapters.keys()].join(', ');
    throw new Error(`Unsupported BROWSER_SERVICE: ${serviceId}. Supported services: ${supported}.`);
  }
  return { ...adapter.service };
}

export async function getActiveBrowserService() {
  const adapters = await loadBrowserServiceAdapters();
  const normalized = normalizeServiceId(config.BROWSER_SERVICE);
  const adapter = adapters.get(normalized);
  if (!adapter) {
    const supported = [...adapters.keys()].join(', ');
    throw new Error(`No browser adapter implemented for BROWSER_SERVICE=${config.BROWSER_SERVICE}. Supported services: ${supported}.`);
  }

  const service = adapter.service;
  return {
    ...service,
    baseUrl: config.SERVICE_BASE_URL ?? service.defaultBaseUrl,
    localModelId: config.LOCAL_MODEL_ID ?? service.defaultModelId,
    authMode: config.SERVICE_AUTH_MODE ?? service.defaultAuthMode ?? 'optional',
    supportsAnonymous: Boolean(service.supportsAnonymous),
    async health() {
      return adapter.health();
    },
    async resetSession() {
      return adapter.resetSession();
    },
    async sendPrompt(prompt, options) {
      return adapter.sendPrompt(prompt, options);
    }
  };
}
