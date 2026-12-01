import dotenv from 'dotenv';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
dotenv.config({ path: ['.env.local', '.env'].map(file => path.join(projectRoot, file)) });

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
  BRIDGE_DERIVE_CHECKPOINTS: z.preprocess(parseBoolean, z.boolean()).default(false),
  BRIDGE_DATABASE_URL: z.preprocess(emptyToUndefined, z.string().optional()),
  BRIDGE_SESSION_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  BRIDGE_CONTEXT_MAX_EST_TOKENS: z.coerce.number().int().nonnegative().default(0),
  BRIDGE_CONTEXT_SOFT_BUDGET_TOKENS: z.coerce.number().int().nonnegative().default(24000),
  BRIDGE_CONTEXT_COMPACT_THRESHOLD_PCT: z.coerce.number().int().min(50).max(95).default(80),
  BRIDGE_RECENT_VERBATIM_TURNS: z.coerce.number().int().min(1).max(50).default(6),
  BRIDGE_LARGE_OUTPUT_CHARS: z.coerce.number().int().min(200).default(2400),
  BRIDGE_MAX_CHAIN_DEPTH: z.coerce.number().int().min(10).max(1000).default(250),
  BRIDGE_AUTO_SKILLS: z.preprocess(parseBoolean, z.boolean()).default(true),
  BRIDGE_AUTO_MEMORY: z.preprocess(parseBoolean, z.boolean()).default(true),
  BRIDGE_MAX_REPAIR_ATTEMPTS: z.coerce.number().int().min(0).max(5).default(2),
  RESPONSE_STORE_DIR: z.preprocess(emptyToUndefined, z.string().optional()),
  CHROME_DEBUG_HOST: z.string().default('127.0.0.1'),
  CHROME_DEBUG_PORT: z.coerce.number().int().positive().default(9222),
  CHROME_AUTO_LAUNCH: z.preprocess(parseBoolean, z.boolean()).default(false),
  CHROME_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
  CHROME_USER_DATA_DIR: z.preprocess(emptyToUndefined, z.string().optional()),
  CHROME_PROFILE_DIRECTORY: z.preprocess(emptyToUndefined, z.string().optional()).default('Default'),
  BROWSER_ACTION_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  BROWSER_PROMPT_ATTACHMENT_THRESHOLD: z.coerce.number().int().positive().default(12000),
  BROWSER_RESPONSE_STABLE_MS: z.coerce.number().int().positive().default(2500),
  BROWSER_NO_RESPONSE_TIMEOUT_MS: z.coerce.number().int().positive().default(90000),
  BROWSER_EMPTY_RESPONSE_TIMEOUT_MS: z.coerce.number().int().positive().default(75000),
  BROWSER_STREAM_STALL_MS: z.coerce.number().int().positive().default(120000),
  BROWSER_MAX_RESPONSE_WAIT_MS: z.coerce.number().int().positive().default(600000),
  BROWSER_CLOSE_TAB_AFTER_RESPONSE: z.preprocess(parseBoolean, z.boolean()).default(true),
  BROWSER_MAX_CONCURRENCY: z.coerce.number().int().positive().default(1),
  LOG_FORMAT: z.enum(['dev', 'combined', 'tiny', 'none']).default('dev')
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
  systemPromptPath: path.resolve(projectRoot, 'system/browser-protocol.md'),
  responseStoreDir: parsed.data.RESPONSE_STORE_DIR
    ? path.resolve(projectRoot, parsed.data.RESPONSE_STORE_DIR)
    : path.join(os.homedir(), '.browser-llm-bridge', 'responses'),
  chromeDebugUrl: `http://${parsed.data.CHROME_DEBUG_HOST}:${parsed.data.CHROME_DEBUG_PORT}`
};
