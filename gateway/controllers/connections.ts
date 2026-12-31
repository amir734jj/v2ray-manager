import express from 'express';
import createError from 'http-errors';
import { connectionsSnapshot, sameOrigin } from '../services';

export function createConnectionsController({ tunnels, auth }) {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.get('/api/destinations', auth.requireUser, auth.requireAdmin, async (request, response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await tunnels.searchDestinations(request.query));
  });
  router.post(
    '/api/destinations/retention',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    express.json({ limit: '2kb' }),
    async (request, response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.setDestinationRetention(request.body?.hours));
    },
  );
  router.get('/api/connections', auth.requireUser, auth.requireAdmin, async (_request, response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await connectionsSnapshot(tunnels));
  });
  router.get('/api/connections/:id/profiles', auth.requireUser, auth.requireAdmin, async (request, response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await tunnels.profiles(request.params.id));
  });
  router.get('/api/connections/traffic-history', auth.requireUser, auth.requireAdmin, async (request, response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await tunnels.trafficHistory(undefined, request.query.range));
  });
  router.get('/api/connections/:id/traffic-history', auth.requireUser, auth.requireAdmin, async (request, response) => {
    if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
    response.json(await tunnels.trafficHistory(request.params.id, request.query.range));
  });
  router.post(
    '/api/connections',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    express.json({ limit: '2kb' }),
    async (request, response) => {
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
    async (request, response) => {
      if (!tunnels) throw createError(503, 'Tunnel management is unavailable');
      response.json(await tunnels.change(request.params.id, request.params.action, request.body));
    },
  );
  return router;
}
