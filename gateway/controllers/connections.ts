import express, { type Request, type Response } from 'express';
import createError from 'http-errors';
import { connectionsSnapshot, createSubscriptionTester, sameOrigin } from '../services';
import type { Auth, ConnectionService } from '../types';

export function createConnectionsController({ tunnels, auth }: { tunnels: ConnectionService | undefined; auth: Auth }) {
  const router = express.Router({ strict: true, caseSensitive: true });
  const tester = createSubscriptionTester(tunnels);
  router.get('/api/destinations', auth.requireUser, auth.requireAdmin, async (request: Request, response: Response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await tunnels.searchDestinations({ q: request.query.q, cursor: request.query.cursor }));
  });
  router.post(
    '/api/destinations/retention',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    express.json({ limit: '2kb' }),
    async (request: Request, response: Response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.setDestinationRetention(request.body?.hours));
    },
  );
  router.get('/api/connections', auth.requireUser, auth.requireAdmin, async (_request: Request, response: Response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await connectionsSnapshot(tunnels));
  });
  router.get(
    '/api/connections/:id/profiles',
    auth.requireUser,
    auth.requireAdmin,
    async (request: Request, response: Response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.profiles(String(request.params.id)));
    },
  );
  router.get('/api/connections/:id/test', auth.requireUser, auth.requireAdmin, (request: Request, response: Response) => {
    response.json(tester.get(String(request.params.id)));
  });
  router.post(
    '/api/connections/:id/test',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    async (request: Request, response: Response) => {
      response.status(202).json(await tester.start(String(request.params.id)));
    },
  );
  router.get(
    '/api/connections/traffic-history',
    auth.requireUser,
    auth.requireAdmin,
    async (request: Request, response: Response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.trafficHistory(undefined, request.query.range));
    },
  );
  router.get(
    '/api/connections/:id/traffic-history',
    auth.requireUser,
    auth.requireAdmin,
    async (request: Request, response: Response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.trafficHistory(String(request.params.id), request.query.range));
    },
  );
  router.post(
    '/api/connections',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    express.json({ limit: '2kb' }),
    async (request: Request, response: Response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.status(201).json(await tunnels.create(request.body?.name, request.body?.maxConcurrentIps));
    },
  );
  router.post(
    '/api/connections/:id/:action',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    express.json({ limit: '2kb' }),
    async (request: Request, response: Response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.change(String(request.params.id), String(request.params.action), request.body));
    },
  );
  return router;
}
