import createError from 'http-errors';
import lodash from 'lodash';
import { isPublicIp } from '../services';
import { CLOSE_REASON, REJECTION_REASON } from '../shared';
import type { TransportConnection, TransportSocket, TunnelSocketsMap } from './index.ts';

export type TunnelIpPolicy = { id: string; maxConcurrentIps: number };

export function isIpLimitReached(
  ips: Iterable<string>,
  ip: string | null | undefined,
  maxConcurrentIps: number,
): boolean {
  if (maxConcurrentIps <= 0 || !lodash.isString(ip) || !isPublicIp(ip)) return false;
  const publicIps = new Set(lodash.filter(Array.from(ips), (value) => isPublicIp(value)));
  return !publicIps.has(ip) && publicIps.size >= maxConcurrentIps;
}

export function checkTunnelIp(
  tunnel: TunnelIpPolicy,
  metadata: { ip?: string | null },
  tunnelSockets: TunnelSocketsMap,
  blocklist: { has: (ip: string) => boolean },
): void {
  if (metadata.ip && blocklist.has(metadata.ip)) {
    throw createError(403, 'Gateway connection blocked', { reason: REJECTION_REASON.IP_BLOCKED });
  }
  if (tunnel.maxConcurrentIps <= 0) return;
  if (!metadata.ip) {
    throw createError(403, 'Gateway limited connection rejected: client IP unavailable', {
      reason: REJECTION_REASON.CLIENT_IP_UNAVAILABLE,
    });
  }
  const ips = activeTunnelIps(tunnelSockets, tunnel.id);
  if (isIpLimitReached(ips, metadata.ip, tunnel.maxConcurrentIps)) {
    throw createError(429, 'Gateway concurrent IP limit reached', {
      reason: REJECTION_REASON.IP_LIMIT,
      activeIpCount: ips.size,
      maxConcurrentIps: tunnel.maxConcurrentIps,
    });
  }
}

export function trackTunnelSocket(
  tunnelSockets: TunnelSocketsMap,
  socket: TransportSocket,
  connection: TransportConnection,
): void {
  const id = connection.client.tunnelId;
  if (!id) return;
  let group = tunnelSockets.get(id);
  if (!group) {
    group = new Map();
    tunnelSockets.set(id, group);
  }
  group.set(socket, connection);
  socket.once('close', () => {
    group.delete(socket);
    if (group.size === 0) tunnelSockets.delete(id);
  });
}

export function disconnectTunnelSockets(
  tunnelSockets: TunnelSocketsMap,
  id: string,
  reason: string = CLOSE_REASON.SUBSCRIPTION_DISABLED,
  transport?: string,
  protocol?: string,
): void {
  const group = tunnelSockets.get(id);
  if (!group) return;
  for (const [socket, connection] of group) {
    if (
      (!transport || connection.client.transport === transport) &&
      (!protocol || connection.client.protocol === protocol)
    ) {
      connection.blocked = true;
      connection.diagnostics?.gatewayClose(reason);
      socket.destroy();
    }
  }
}

export function activeTunnelIps(tunnelSockets: TunnelSocketsMap, id: string): Set<string> {
  const ips = new Set<string>();
  const group = tunnelSockets.get(id);
  if (!group) return ips;
  for (const [socket, connection] of group) {
    if (!socket.destroyed && !connection.blocked && connection.client.ip && isPublicIp(connection.client.ip)) {
      ips.add(connection.client.ip);
    }
  }
  return ips;
}
