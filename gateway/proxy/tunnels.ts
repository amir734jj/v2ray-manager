import { randomUUID } from 'node:crypto';
import { parsePort } from '../config';
import { clientAddress, MAX_USER_AGENT_LENGTH, trackConnection } from '../services';
import { parseTunnelPath } from './paths.ts';
import { checkTunnelIp, trackTunnelSocket } from './sockets.ts';
import { createTunnelDiagnostics } from './diagnostics.ts';

export function createTunnelHandler({
  tunnels,
  routes,
  blocklist,
  logger,
  sockets,
  tunnelSockets,
  wsConnections,
  proxy,
  trustCloudflareHeaders = 'auto',
  trustProxy,
  diagnostics = createTunnelDiagnostics({ logger }),
}) {
  function clientMetadata(request) {
    const { headers } = request;
    return {
      ...clientAddress(request, { trustProxy, trustCloudflareHeaders, logger }),
      userAgent: headers['user-agent']?.trim().slice(0, MAX_USER_AGENT_LENGTH) || 'Unknown',
    };
  }

  function upgradeTunnel(request, socket, head, attempt) {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path.startsWith('/socket.io/')) return;
    const parsed = parseTunnelPath(path);
    if (!parsed) {
      diagnostics.rejected(attempt, 404, 'unknown_tunnel_path');
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (diagnostics.enabled) {
      Object.assign(attempt, { ...clientMetadata(request), connectionId: randomUUID(), protocol: parsed.protocol });
    }
    const tunnel = tunnels.authorize(path);
    if (socket.destroyed) return;
    if (!tunnel) {
      diagnostics.rejected(attempt, 403, 'credential_unavailable');
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    Object.assign(attempt, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
    let target = routes.get(`/${tunnel.protocol}`);
    if (tunnel.upstreamPort !== undefined) {
      const endpoint = new URL(target);
      endpoint.port = String(parsePort(tunnel.upstreamPort, 'Tunnel upstream port'));
      target = endpoint.href;
    }
    const metadata = diagnostics.enabled ? attempt : clientMetadata(request);
    Object.assign(attempt, {
      ...metadata,
      connectionId: attempt.connectionId ?? randomUUID(),
      protocol: tunnel.protocol,
    });
    try {
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);
    } catch (error) {
      if (!error.reason) throw error;
      const details = { activeIpCount: error.activeIpCount, maxConcurrentIps: error.maxConcurrentIps };
      logger.warn(
        {
          tunnelId: tunnel.id,
          protocol: tunnel.protocol,
          ...metadata,
          ...details,
        },
        error.message,
      );
      diagnostics.rejected(attempt, error.status, error.reason, details);
      const body = error.reason === 'ip_blocked' ? 'Blocked\n' : '';
      const status = error.status === 429 ? '429 Too Many Requests' : '403 Forbidden';
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      return;
    }
    const client = {
      ...attempt,
      transport: 'ws',
      protocol: tunnel.protocol,
      tunnelId: tunnel.id,
      subscriptionName: tunnel.name,
      connectedAt: new Date().toISOString(),
    };
    const connection = {
      client,
      fail: trackConnection('ws', client.protocol, socket, { ...client, bufferedBytes: head.length }),
      blocked: false,
    };
    connection.diagnostics = diagnostics.track(socket, client, head.length);
    sockets.set(socket, connection);
    trackTunnelSocket(tunnelSockets, socket, connection);
    wsConnections.set(request, connection);
    request.url = `/${tunnel.protocol}`;
    proxy.ws(request, socket, head, { target });
  }

  return (request, socket, head) => {
    const attempt = {};
    try {
      upgradeTunnel(request, socket, head, attempt);
    } catch (error) {
      logger.error({ err: error }, 'Tunnel authorization failed');
      diagnostics.rejected(attempt, 503, 'authorization_or_proxy_failure', { errorCode: error.code ?? null });
      if (!socket.destroyed)
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  };
}
