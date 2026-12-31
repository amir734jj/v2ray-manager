import type { ErrorRequestHandler } from 'express';
import lodash from 'lodash';
import type { Logger } from 'pino';

type GatewayError = Error & { status?: number; type?: string };

export function errorCode(error: unknown): string | undefined {
  if (!lodash.isObject(error)) return undefined;
  const { code } = error as { code?: unknown };
  return lodash.isString(code) ? code : undefined;
}

export function originalErrorCode(error: unknown): string | undefined {
  if (!lodash.isObject(error)) return undefined;
  return errorCode((error as { original?: unknown }).original);
}

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error: GatewayError, _request, response, next) => {
    const { status: statusCode } = error;
    const status =
      lodash.isNumber(statusCode) && lodash.isInteger(statusCode) && statusCode >= 400 && statusCode < 500
        ? statusCode
        : 500;
    const message = error.type === 'entity.parse.failed' ? 'Invalid JSON request' : error.message;
    if (status < 500) logger.warn({ status, reason: message }, 'Gateway status page error');
    else logger.error({ err: error }, 'Gateway status page error');
    if (response.headersSent) {
      next(error);
      return;
    }
    response.status(status).json({ error: status < 500 ? message : 'Internal Server Error' });
  };
}
