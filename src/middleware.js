import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

function constantTimeMatch(actual, expected) {
  const a = Buffer.from(actual ?? '');
  const b = Buffer.from(expected ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function requireLocalAuth(req, res, next) {
  if (!config.LOCAL_API_KEY) return next();

  const auth = req.header('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;

  if (!token || !constantTimeMatch(token, config.LOCAL_API_KEY)) {
    return res.status(401).json({
      error: {
        message: 'Unauthorized local proxy request',
        type: 'invalid_request_error',
        code: 'invalid_local_api_key'
      }
    });
  }

  return next();
}

const databaseUnavailable = new Set(['ECONNREFUSED', '57P01', '42P01', '57014']);

export function errorHandler(error, _req, res, _next) {
  if (res.headersSent) return _next(error);
  const unavailable = databaseUnavailable.has(error.code);
  const fallbackStatus = unavailable ? 503 : 500;
  const status = Number.isInteger(error.status) ? error.status : fallbackStatus;
  const payload = error.payload ?? { error: publicError(error, status, unavailable) };
  return res.status(status).json(payload);
}


function publicError(error, status, unavailable) {
  if (unavailable) return { message: 'A required local service is unavailable.', type: 'proxy_error', code: 'local_service_unavailable' };
  if (status === 500) return { message: 'Unexpected proxy error', type: 'proxy_error' };
  return { message: error.message, type: 'proxy_error', ...(error.code ? { code: error.code } : {}) };
}
