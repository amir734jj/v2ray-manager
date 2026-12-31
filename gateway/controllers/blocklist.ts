import express, { type NextFunction, type Request, type Response } from 'express';
import createError from 'http-errors';
import { gatewayEvents, sameOrigin } from '../services';
import type { Auth, BlocklistControls } from '../shared';
import { GATEWAY_EVENT } from '../shared';

type BlocklistError = Error & { status?: number };

export function createBlocklistController({ blocklist, auth }: { blocklist: BlocklistControls; auth: Auth }) {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.all(
    ['/api/blocklist/block', '/api/blocklist/unblock'],
    (request: Request, response: Response, next: NextFunction) => {
      if (request.method !== 'POST') {
        response.set('Allow', 'POST').status(405).type('text').send('Method Not Allowed\n');
        return;
      }
      if (!blocklist) {
        next(createError(404, 'Blocklist controls are unavailable'));
        return;
      }
      next();
    },
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    express.json({ limit: '1kb' }),
    async (request: Request, response: Response, next: NextFunction) => {
      try {
        if (request.path === '/api/blocklist/block') await blocklist.block(request.body?.ip);
        else await blocklist.unblock(request.body?.ip);
        gatewayEvents.emit(GATEWAY_EVENT.STATUS);
        response.json({ blockedIPs: blocklist.list() });
      } catch (error) {
        const failure = error as BlocklistError;
        if (failure instanceof TypeError) failure.status = 400;
        if (failure instanceof RangeError) failure.status = 409;
        next(failure);
      }
    },
  );
  return router;
}
