import crypto from 'node:crypto';
import { config } from './config.js';

const responseIdToSessionKey = new Map();

function normalize(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeSessionKey(value) {
  const normalized = normalize(value);
  if (!normalized) return null;
  return normalized.slice(0, 256);
}

function hashValue(value) {
  const normalized = normalize(value);
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
}

function sessionKeyFromBody(body) {
  return sanitizeSessionKey(
    body?.browser_session_id
      ?? body?.browser_llm_session
      ?? body?.metadata?.browser_session_id
      ?? body?.metadata?.browser_llm_session
      ?? body?.metadata?.session_id
      ?? body?.user
  );
}

function sessionKeyFromHeader(req) {
  return sanitizeSessionKey(req.get(config.BROWSER_SESSION_HEADER));
}

function previousResponseLookup(body) {
  const previousResponseId = sanitizeSessionKey(body?.previous_response_id);
  if (!previousResponseId) {
    return {
      previousResponseId: null,
      sessionKey: null,
      known: false
    };
  }

  const sessionKey = responseIdToSessionKey.get(previousResponseId) ?? null;
  return {
    previousResponseId,
    sessionKey,
    known: Boolean(sessionKey)
  };
}

function buildSessionInfo(session) {
  return {
    configured_mode: session.configuredMode,
    effective_mode: session.mode,
    session_source: session.source,
    fallback: Boolean(session.fallback),
    fallback_reason: session.fallbackReason ?? null,
    session_key_hash: session.key ? hashValue(session.key) : null,
    previous_response_id_hash: session.previousResponseId ? hashValue(session.previousResponseId) : null,
    previous_response_id_known: session.previousResponseId ? Boolean(session.previousResponseIdKnown) : null
  };
}

export function resolveBrowserSession(req, body = {}) {
  const configuredMode = config.BROWSER_CONVERSATION_MODE;
  const explicitHeaderKey = sessionKeyFromHeader(req);
  const explicitBodyKey = sessionKeyFromBody(body);
  const previous = previousResponseLookup(body);
  const reliableSessionKey = explicitHeaderKey ?? explicitBodyKey ?? previous.sessionKey;

  if (configuredMode === 'per_session' && reliableSessionKey) {
    const source = explicitHeaderKey
      ? `header:${config.BROWSER_SESSION_HEADER}`
      : explicitBodyKey
        ? 'request-body'
        : 'previous_response_id';

    const session = {
      configuredMode,
      mode: 'per_session',
      key: reliableSessionKey,
      source,
      fallback: false,
      fallbackReason: null,
      previousResponseId: previous.previousResponseId,
      previousResponseIdKnown: previous.known
    };
    session.log = buildSessionInfo(session);
    return session;
  }

  const fallbackReason = configuredMode === 'per_session'
    ? previous.previousResponseId && !previous.known
      ? 'unknown-previous-response-id-and-no-explicit-session-key'
      : 'no-reliable-session-key'
    : null;

  const session = {
    configuredMode,
    mode: 'per_request',
    key: `request_${crypto.randomUUID()}`,
    source: configuredMode === 'per_session'
      ? `fallback:${fallbackReason}`
      : 'configured:per_request',
    fallback: configuredMode === 'per_session',
    fallbackReason,
    previousResponseId: previous.previousResponseId,
    previousResponseIdKnown: previous.known
  };
  session.log = buildSessionInfo(session);
  return session;
}

export function browserSessionLogInfo(browserSession) {
  if (!browserSession) return null;
  if (browserSession.log) return browserSession.log;
  return buildSessionInfo({
    configuredMode: browserSession.configuredMode ?? config.BROWSER_CONVERSATION_MODE,
    mode: browserSession.mode ?? 'unknown',
    key: browserSession.key ?? null,
    source: browserSession.source ?? 'unknown',
    fallback: browserSession.fallback ?? false,
    fallbackReason: browserSession.fallbackReason ?? null,
    previousResponseId: browserSession.previousResponseId ?? null,
    previousResponseIdKnown: browserSession.previousResponseIdKnown ?? null
  });
}

export function registerResponseSession(responseId, browserSession) {
  const responseKey = sanitizeSessionKey(responseId);
  if (!responseKey || !browserSession || browserSession.mode !== 'per_session' || !browserSession.key) return;
  responseIdToSessionKey.set(responseKey, browserSession.key);

  const maxEntries = 10000;
  if (responseIdToSessionKey.size > maxEntries) {
    const overflow = responseIdToSessionKey.size - maxEntries;
    for (const key of responseIdToSessionKey.keys()) {
      responseIdToSessionKey.delete(key);
      if (responseIdToSessionKey.size <= maxEntries - overflow) break;
    }
  }
}

export function sessionRouterStats() {
  return {
    conversation_mode: config.BROWSER_CONVERSATION_MODE,
    session_header: config.BROWSER_SESSION_HEADER,
    tracked_response_ids: responseIdToSessionKey.size,
    session_routing_logging: config.LOG_SESSION_ROUTING
  };
}
