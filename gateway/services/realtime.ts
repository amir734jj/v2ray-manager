import { Server } from 'socket.io';
import { authenticateSession } from './accounts.ts';
import { getSessionToken, isSameOrigin } from './auth.ts';
import { gatewayEvents } from './events.ts';
import { connectionsSnapshot, statusSnapshot, usersSnapshot } from './status.ts';
import { createSnapshotCache } from './snapshot-cache.ts';

export function attachRealtime(
  server,
  { accounts, tunnels, blocklist, secureCookies, logger, ipDetails, diagnostics },
) {
  const io = new Server(server, {
    path: '/socket.io/',
    transports: ['websocket'],
    destroyUpgrade: false,
    serveClient: false,
    maxHttpBufferSize: 16384,
  });
  // Long enough for every subscriber in one coalesced wave to share a single computed snapshot.
  const snapshots = {
    status: createSnapshotCache(() => statusSnapshot(blocklist, ipDetails, false), { ttl: 1000 }),
    adminStatus: createSnapshotCache(() => statusSnapshot(blocklist, ipDetails, true, diagnostics), { ttl: 1000 }),
    users: createSnapshotCache(() => usersSnapshot(accounts), { ttl: 1000 }),
    connections: createSnapshotCache(() => connectionsSnapshot(tunnels), { ttl: 1000 }),
  };
  const clients = new Set();
  const notify = (resource) => {
    for (const client of clients) client.schedule(resource);
  };
  const coalesceDelayMs = 200;
  const pendingResources = new Set();
  let pendingTimer;
  function scheduleResource(resource) {
    pendingResources.add(resource);
    if (pendingTimer) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = undefined;
      const resources = [...pendingResources];
      pendingResources.clear();
      if (resources.includes('status')) {
        snapshots.status.invalidate();
        snapshots.adminStatus.invalidate();
      }
      if (resources.includes('users')) snapshots.users.invalidate();
      if (resources.includes('connections')) snapshots.connections.invalidate();
      for (const resourceName of resources) notify(resourceName);
    }, coalesceDelayMs);
    pendingTimer.unref();
  }
  const onStatus = () => scheduleResource('status');
  const onUsers = () => scheduleResource('users');
  const onConnections = () => scheduleResource('connections');
  const onHeartbeat = onConnections;
  const onRevoked = (token) => {
    for (const client of clients) {
      if (client.token === token) client.expire();
    }
  };
  gatewayEvents.on('status', onStatus);
  gatewayEvents.on('users', onUsers);
  gatewayEvents.on('connections', onConnections);
  gatewayEvents.on('heartbeat', onHeartbeat);
  gatewayEvents.on('session-revoked', onRevoked);
  server.once('close', () => {
    clearTimeout(pendingTimer);
    gatewayEvents.off('status', onStatus);
    gatewayEvents.off('users', onUsers);
    gatewayEvents.off('connections', onConnections);
    gatewayEvents.off('heartbeat', onHeartbeat);
    gatewayEvents.off('session-revoked', onRevoked);
  });

  io.use(async (socket, next) => {
    if (!isSameOrigin(socket.request.headers)) {
      const error = new Error('A same-origin request is required');
      error.data = { code: 'FORBIDDEN' };
      next(error);
      return;
    }
    const token = getSessionToken(socket.request, secureCookies);
    try {
      const user = await authenticateSession(accounts, token);
      if (!user) {
        const error = new Error('Please log in with an active account');
        error.data = { code: 'UNAUTHORIZED' };
        next(error);
        return;
      }
      socket.data.token = token;
      next();
    } catch (error) {
      logger.error({ err: error }, 'Realtime authentication failed');
      const failure = new Error('Realtime authentication is unavailable');
      failure.data = { code: 'UNAVAILABLE' };
      next(failure);
    }
  });

  io.on('connection', (socket) => {
    const subscriptions = new Set();
    const pending = new Set();
    let timer;
    let sending = false;
    const client = {
      token: socket.data.token,
      expire() {
        socket.emit('session-expired');
        socket.disconnect(true);
      },
      schedule(resource) {
        if (!subscriptions.has(resource) || !socket.connected) return;
        pending.add(resource);
        if (!timer && !sending) {
          timer = setTimeout(flush, 100);
          timer.unref();
        }
      },
    };
    clients.add(client);

    async function flush() {
      timer = undefined;
      if (sending || !socket.connected) return;
      sending = true;
      const resources = [...pending];
      pending.clear();
      try {
        const user = await authenticateSession(accounts, client.token);
        if (!socket.connected) return;
        if (!user) {
          client.expire();
          return;
        }
        for (const resourceName of resources) {
          if (subscriptions.has(resourceName)) {
            if (resourceName !== 'status' && !user.admin) {
              subscriptions.delete(resourceName);
              socket.emit('resource-error', { resource: resourceName, message: 'Administrator access is required' });
            } else {
              let snapshot;
              if (resourceName === 'status') snapshot = user.admin ? snapshots.adminStatus : snapshots.status;
              else snapshot = snapshots[resourceName];
              const data = await snapshot.get();
              if (socket.connected && subscriptions.has(resourceName)) {
                socket.emit('resource', { resource: resourceName, data });
              }
            }
          }
        }
      } catch (error) {
        logger.error({ err: error }, 'Realtime update failed');
        if (socket.connected) {
          for (const resource of resources) {
            if (subscriptions.has(resource)) {
              socket.emit('resource-error', {
                resource,
                message: 'Realtime update failed; retrying on the next change',
              });
            }
          }
        }
      } finally {
        sending = false;
        if (socket.connected && pending.size && !timer) {
          timer = setTimeout(flush, 100);
          timer.unref();
        }
      }
    }

    socket.on('subscribe', (resource) => {
      if (!['status', 'users', 'connections'].includes(resource)) {
        socket.emit('resource-error', {
          resource: typeof resource === 'string' ? resource : '',
          message: 'Unknown realtime resource',
        });
        return;
      }
      subscriptions.add(resource);
      client.schedule(resource);
    });
    socket.on('unsubscribe', (resource) => {
      subscriptions.delete(resource);
      pending.delete(resource);
    });
    socket.on('disconnect', () => {
      clearTimeout(timer);
      clients.delete(client);
    });
  });
  return io;
}
