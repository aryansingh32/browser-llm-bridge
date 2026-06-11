import { config } from './config.js';

export function requireLocalAuth(req, res, next) {
  if (!config.LOCAL_API_KEY) return next();

  const auth = req.header('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;

  if (token !== config.LOCAL_API_KEY) {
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

export function errorHandler(error, _req, res, _next) {
  const status = Number.isInteger(error.status) ? error.status : 500;
  const payload = error.payload ?? {
    error: {
      message: error.message || 'Unexpected proxy error',
      type: 'proxy_error'
    }
  };
  res.status(status).json(payload);
}
