import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function emptyToUndefined(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
  return value;
}

const EnvSchema = z.object({
  BROWSER_SERVICE: z.preprocess(emptyToUndefined, z.string().optional()).default('chatgpt'),
  LOCAL_MODEL_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(11434),
  LOCAL_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  SYSTEM_PROMPT_PATH: z.string().default('system/browser-protocol.md'),
  SERVICE_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  SERVICE_AUTH_MODE: z.preprocess(emptyToUndefined, z.enum(['optional', 'required']).optional()).default('optional'),
  BROWSER_CONVERSATION_MODE: z.preprocess(emptyToUndefined, z.enum(['per_request', 'per_session']).optional()).default('per_request'),
  BROWSER_SESSION_HEADER: z.preprocess(emptyToUndefined, z.string().optional()).default('X-Browser-LLM-Session'),
  BROWSER_CLOSE_TAB_AFTER_RESPONSE: z.preprocess(parseBoolean, z.boolean()).default(true),
  BROWSER_SESSION_IDLE_TTL_SECONDS: z.coerce.number().int().positive().default(1800),
  BROWSER_MAX_PARALLEL_REQUESTS: z.coerce.number().int().positive().default(2),
  CHROME_DEBUG_HOST: z.string().default('127.0.0.1'),
  CHROME_DEBUG_PORT: z.coerce.number().int().positive().default(9222),
  CHROME_AUTO_LAUNCH: z.preprocess(parseBoolean, z.boolean()).default(false),
  CHROME_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
  CHROME_USER_DATA_DIR: z.preprocess(emptyToUndefined, z.string().optional()),
  CHROME_PROFILE_DIRECTORY: z.preprocess(emptyToUndefined, z.string().optional()).default('Default'),
  BROWSER_ACTION_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  BROWSER_RESPONSE_STABLE_MS: z.coerce.number().int().positive().default(2500),
  BROWSER_MAX_RESPONSE_WAIT_MS: z.coerce.number().int().positive().default(600000),
  LOG_FORMAT: z.enum(['dev', 'combined', 'tiny', 'none']).default('dev'),
  LOG_SESSION_ROUTING: z.preprocess(parseBoolean, z.boolean()).default(true)
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  const message = parsed.error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${message}`);
}

export const config = {
  ...parsed.data,
  BROWSER_SERVICE: String(parsed.data.BROWSER_SERVICE).trim().toLowerCase(),
  projectRoot,
  systemPromptPath: path.resolve(projectRoot, parsed.data.SYSTEM_PROMPT_PATH),
  chromeDebugUrl: `http://${parsed.data.CHROME_DEBUG_HOST}:${parsed.data.CHROME_DEBUG_PORT}`
};
