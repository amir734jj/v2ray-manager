import lodash from 'lodash';
import createError from 'http-errors';
import { isPublicIp } from '../services';

export function isIpLimitReached(ips, ip, maxConcurrentIps) {
  if (maxConcurrentIps <= 0 || !isPublicIp(ip)) return false;
  const publicIps = new Set(lodash.filter([...ips], isPublicIp));
  return !publicIps.has(ip) && publicIps.size >= maxConcurrentIps;
}

export function checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist) {
  if (metadata.ip && blocklist.has(metadata.ip)) {
    throw createError(403, 'Gateway connection blocked', { reason: 'ip_blocked' });
  }
  if (tunnel.maxConcurrentIps <= 0) return;
  if (!metadata.ip) {
    throw createError(403, 'Gateway limited connection rejected: client IP unavailable', {
      reason: 'client_ip_unavailable',
    });
  }
  const ips = activeTunnelIps(tunnelSockets, tunnel.id);
  if (isIpLimitReached(ips, metadata.ip, tunnel.maxConcurrentIps)) {
    throw createError(429, 'Gateway concurrent IP limit reached', {
      reason: 'ip_limit',
      activeIpCount: ips.size,
      maxConcurrentIps: tunnel.maxConcurrentIps,
    });
  }
}

export function trackTunnelSocket(tunnelSockets, socket, connection) {
  const id = connection.client.tunnelId;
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

export function disconnectTunnelSockets(tunnelSockets, id, reason = 'subscription_disabled', transport, protocol) {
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
export function activeTunnelIps(tunnelSockets, id) {
  const ips = new Set();
  const group = tunnelSockets.get(id);
  if (!group) return ips;
  for (const [socket, connection] of group) {
    if (!socket.destroyed && !connection.blocked && connection.client.ip && isPublicIp(connection.client.ip)) {
      ips.add(connection.client.ip);
    }
  }
  return ips;
}
