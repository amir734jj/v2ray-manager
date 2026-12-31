import type { Server as HttpServer } from 'node:http';
import lodash from 'lodash';
import { Server } from 'socket.io';
import type { Logger } from 'pino';
import { authenticateSession, type Accounts, IpDetails, createConnectionService } from './index.ts';
import {
  getSessionToken,
  isSameOrigin,
  gatewayEvents,
  connectionsSnapshot,
  statusSnapshot,
  usersSnapshot,
  createSnapshotCache,
} from './index.ts';

import type { createBlocklist } from '../database';
import {
  GATEWAY_EVENT,
  REALTIME_ERROR_CODE,
  REALTIME_RESOURCE,
  type RealtimeErrorCode,
  type RealtimeResource,
} from '../shared';

type ConnectionService = ReturnType<typeof createConnectionService>;
type Blocklist = Awaited<ReturnType<typeof createBlocklist>>;
type RealtimeError = Error & { data?: { code: RealtimeErrorCode } };

function createRealtimeError(message: string, code: RealtimeErrorCode): RealtimeError {
  const error: RealtimeError = new Error(message);
  error.data = { code };
  return error;
}

export function attachRealtime(
  server: HttpServer,
  {
    accounts,
    tunnels,
    blocklist,
    secureCookies,
    logger,
    ipDetails,
    diagnostics,
  }: {
    accounts: Accounts;
    tunnels: ConnectionService;
    blocklist: Blocklist;
    secureCookies: boolean;
    logger: Logger;
    ipDetails: IpDetails;
    diagnostics: () => unknown;
  },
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
  type RealtimeClient = {
    token: string | undefined;
    expire: () => void;
    schedule: (resource: RealtimeResource) => void;
  };
  const clients = new Set<RealtimeClient>();
  const notify = (resource: RealtimeResource) => {
    for (const client of clients) client.schedule(resource);
  };
  const coalesceDelayMs = 200;
  const pendingResources = new Set<RealtimeResource>();
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleResource(resource: RealtimeResource) {
    pendingResources.add(resource);
    if (pendingTimer) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = undefined;
      const resources = [...pendingResources];
      pendingResources.clear();
      if (lodash.includes(resources, REALTIME_RESOURCE.STATUS)) {
        snapshots.status.invalidate();
        snapshots.adminStatus.invalidate();
      }
      if (lodash.includes(resources, REALTIME_RESOURCE.USERS)) snapshots.users.invalidate();
      if (lodash.includes(resources, REALTIME_RESOURCE.CONNECTIONS)) snapshots.connections.invalidate();
      for (const resourceName of resources) notify(resourceName);
    }, coalesceDelayMs);
    pendingTimer.unref();
  }
  const onStatus = () => scheduleResource(REALTIME_RESOURCE.STATUS);
  const onUsers = () => scheduleResource(REALTIME_RESOURCE.USERS);
  const onConnections = () => scheduleResource(REALTIME_RESOURCE.CONNECTIONS);
  const onHeartbeat = onConnections;
  const onRevoked = (token: string | undefined) => {
    for (const client of clients) {
      if (client.token === token) client.expire();
    }
  };
  gatewayEvents.on(GATEWAY_EVENT.STATUS, onStatus);
  gatewayEvents.on(GATEWAY_EVENT.USERS, onUsers);
  gatewayEvents.on(GATEWAY_EVENT.CONNECTIONS, onConnections);
  gatewayEvents.on(GATEWAY_EVENT.HEARTBEAT, onHeartbeat);
  gatewayEvents.on(GATEWAY_EVENT.SESSION_REVOKED, onRevoked);
  server.once('close', () => {
    if (pendingTimer) clearTimeout(pendingTimer);
    gatewayEvents.off(GATEWAY_EVENT.STATUS, onStatus);
    gatewayEvents.off(GATEWAY_EVENT.USERS, onUsers);
    gatewayEvents.off(GATEWAY_EVENT.CONNECTIONS, onConnections);
    gatewayEvents.off(GATEWAY_EVENT.HEARTBEAT, onHeartbeat);
    gatewayEvents.off(GATEWAY_EVENT.SESSION_REVOKED, onRevoked);
  });

  io.use(async (socket, next) => {
    if (!isSameOrigin(socket.request.headers)) {
      next(createRealtimeError('A same-origin request is required', REALTIME_ERROR_CODE.FORBIDDEN));
      return;
    }
    const token: string | undefined = getSessionToken(socket.request, secureCookies);
    try {
      const user = await authenticateSession(accounts, token);
      if (!user) {
        next(createRealtimeError('Please log in with an active account', REALTIME_ERROR_CODE.UNAUTHORIZED));
        return;
      }
      socket.data.token = token;
      next();
    } catch (error) {
      logger.error({ err: error }, 'Realtime authentication failed');
      next(createRealtimeError('Realtime authentication is unavailable', REALTIME_ERROR_CODE.UNAVAILABLE));
    }
  });

  io.on('connection', (socket) => {
    const subscriptions = new Set<RealtimeResource>();
    const pending = new Set<RealtimeResource>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sending = false;
    const { token } = socket.data;
    const client: RealtimeClient = {
      token,
      expire() {
        socket.emit('session-expired');
        socket.disconnect(true);
      },
      schedule(resource: RealtimeResource) {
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
            if (resourceName !== REALTIME_RESOURCE.STATUS && !user.admin) {
              subscriptions.delete(resourceName);
              socket.emit('resource-error', { resource: resourceName, message: 'Administrator access is required' });
            } else {
              let snapshot: { get: () => Promise<unknown> } = snapshots.connections;
              if (resourceName === REALTIME_RESOURCE.STATUS) {
                snapshot = user.admin ? snapshots.adminStatus : snapshots.status;
              } else if (resourceName === REALTIME_RESOURCE.USERS) snapshot = snapshots.users;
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

    const realtimeResources: readonly string[] = Object.values(REALTIME_RESOURCE);
    socket.on('subscribe', (resource: unknown) => {
      if (!lodash.isString(resource) || !lodash.includes(realtimeResources, resource)) {
        socket.emit('resource-error', {
          resource: lodash.isString(resource) ? resource : '',
          message: 'Unknown realtime resource',
        });
        return;
      }
      const resourceName = resource as RealtimeResource;
      subscriptions.add(resourceName);
      client.schedule(resourceName);
    });
    socket.on('unsubscribe', (resource: unknown) => {
      subscriptions.delete(resource as RealtimeResource);
      pending.delete(resource as RealtimeResource);
    });
    socket.on('disconnect', () => {
      if (timer) clearTimeout(timer);
      clients.delete(client);
    });
  });
  return io;
}
