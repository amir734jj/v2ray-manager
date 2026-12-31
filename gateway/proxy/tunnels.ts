import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { ProxyServer } from 'http-proxy-3';
import type { Logger } from 'pino';
import { parsePort } from '../config';
import { clientAddress, errorCode } from '../services';
import type { TrustProxy } from '../services';

import { REJECTION_REASON, TRANSPORT } from '../shared';
import { parseTunnelPath, checkTunnelIp } from './index.ts';

import {
  createTunnelDiagnostics,
  type DiagnosticsClient,
  type TunnelDiagnostics,
  registerTransportConnection,
  userAgentOf,
  writeTunnelRejection,
  type TunnelRejectionError,
  BlocklistLookup,
  SocketRecords,
  TransportConnection,
  TunnelAttempt,
  TunnelAuthorizer,
  TunnelClient,
  TunnelSocketsMap,
} from './index.ts';

export type TunnelHandlerOptions = {
  tunnels: TunnelAuthorizer;
  routes: Map<string, string>;
  blocklist: BlocklistLookup;
  logger: Logger;
  sockets: SocketRecords;
  tunnelSockets: TunnelSocketsMap;
  wsConnections: WeakMap<IncomingMessage, TransportConnection>;
  proxy: ProxyServer;
  trustCloudflareHeaders?: boolean | 'auto';
  trustProxy?: TrustProxy;
  diagnostics?: TunnelDiagnostics;
};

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
}: TunnelHandlerOptions) {
  function clientMetadata(request: IncomingMessage) {
    const { headers } = request;
    return {
      ...clientAddress(request, { trustProxy, trustCloudflareHeaders, logger }),
      userAgent: userAgentOf(headers['user-agent'], { trim: true }),
    };
  }

  function upgradeTunnel(request: IncomingMessage, socket: Socket, head: Buffer, attempt: TunnelAttempt) {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path.startsWith('/socket.io/')) return;
    const parsed = parseTunnelPath(path);
    if (!parsed) {
      diagnostics.rejected(attempt, 404, REJECTION_REASON.UNKNOWN_TUNNEL_PATH);
      writeTunnelRejection(socket, 404);
      return;
    }
    if (diagnostics.enabled) {
      Object.assign(attempt, { ...clientMetadata(request), connectionId: randomUUID(), protocol: parsed.protocol });
    }
    const tunnel = tunnels.authorize(path);
    if (socket.destroyed) return;
    if (!tunnel) {
      diagnostics.rejected(attempt, 403, REJECTION_REASON.CREDENTIAL_UNAVAILABLE);
      writeTunnelRejection(socket, 403);
      return;
    }
    Object.assign(attempt, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
    let target = routes.get(`/${tunnel.protocol}`);
    if (!target) {
      diagnostics.rejected(attempt, 503, REJECTION_REASON.UNKNOWN_UPSTREAM_ROUTE);
      writeTunnelRejection(socket, 503);
      return;
    }
    if (tunnel.upstreamPort !== undefined) {
      const endpoint = new URL(target);
      endpoint.port = String(parsePort(tunnel.upstreamPort, 'Tunnel upstream port'));
      target = endpoint.href;
    }
    const metadata: DiagnosticsClient | ReturnType<typeof clientMetadata> = diagnostics.enabled
      ? attempt
      : clientMetadata(request);
    Object.assign(attempt, {
      ...metadata,
      connectionId: attempt.connectionId ?? randomUUID(),
      protocol: tunnel.protocol,
    });
    try {
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);
    } catch (error) {
      const failure = error as TunnelRejectionError;
      if (!failure.reason) throw error;
      const details = { activeIpCount: failure.activeIpCount, maxConcurrentIps: failure.maxConcurrentIps };
      logger.warn(
        {
          tunnelId: tunnel.id,
          protocol: tunnel.protocol,
          ...metadata,
          ...details,
        },
        failure.message,
      );
      diagnostics.rejected(attempt, failure.status ?? 503, failure.reason, details);
      writeTunnelRejection(
        socket,
        failure.status ?? 503,
        failure.reason === REJECTION_REASON.IP_BLOCKED ? 'Blocked\n' : '',
      );
      return;
    }
    const connection = registerTransportConnection({
      transport: TRANSPORT.WS,
      protocol: tunnel.protocol,
      attempt: {
        ...attempt,
        transport: TRANSPORT.WS,
        tunnelId: tunnel.id,
        subscriptionName: tunnel.name,
      } as TunnelClient,
      tracked: socket,
      sockets,
      tunnelSockets,
      diagnostics,
      bufferedBytes: head.length,
    });
    wsConnections.set(request, connection);
    request.url = `/${tunnel.protocol}`;
    proxy.ws(request, socket, head, { target });
  }

  return (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const attempt: TunnelAttempt = {};
    try {
      upgradeTunnel(request, socket, head, attempt);
    } catch (error) {
      logger.error({ err: error }, 'Tunnel authorization failed');
      diagnostics.rejected(attempt, 503, REJECTION_REASON.AUTHORIZATION_OR_PROXY_FAILURE, {
        errorCode: errorCode(error) ?? null,
      });
      writeTunnelRejection(socket, 503);
    }
  };
}
