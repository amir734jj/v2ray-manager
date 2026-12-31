import express, { type Request, type Response } from 'express';
import createError from 'http-errors';
import type { ConnectionService } from '../shared';

export function createSubscriptionsRouter({ tunnels }: { tunnels: ConnectionService | undefined }) {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.get('/subscriptions/:token/v2rayng', async (request: Request, response: Response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response
      .set('Cache-Control', 'no-store')
      .attachment('v2rayng-subscription.json')
      .json(await tunnels.subscriptionJson(String(request.params.token)));
  });
  router.get('/subscriptions/:token', async (request: Request, response: Response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    const client = /^v2rayNG\//i.test(request.get('User-Agent') ?? '') ? 'v2rayng' : '';
    response.vary('User-Agent');
    response.type('text/plain').send(await tunnels.subscription(String(request.params.token), client));
  });
  return router;
}
