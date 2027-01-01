import httpProxy from 'http-proxy-3';
import lodash from 'lodash';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { parsePort } from '../config';
import { createTrafficMeter, protocols } from '../services';
import type { TrustProxy, TrafficMeter, TrafficMeasurement } from '../services';
import type { ConnectionSnapshotPayload } from '../database';
import type { Blocklist } from '../types';
import { CLOSE_REASON, TRANSPORT } from '../shared';
import {
  createGatewayHandler,
  type GatewayHandlerOptions,
  SocketRecords,
  TransportConnection,
  TunnelAuthorizer,
  TunnelSocketsMap,
} from './index.ts';
import {
  createTunnelHandler,
  activeTunnelIps,
  disconnectTunnelSockets,
  logUpstreamTraffic,
  createTunnelDiagnostics,
  createGrpcGateway,
  createHttpUpgradeGateway,
  createXhttpGateway,
} from './index.ts';

export type GatewayProxyOptions = {
  upstreamHost: string;
  ports: Record<string, string | number>;
  blocklist: Blocklist;
  logger: Logger;
  trustCloudflareHeaders?: boolean | 'auto';
  trustProxy?: TrustProxy;
  logTraffic?: boolean;
  tunnelDiagnostics?: boolean;
  onDiagnosticsChange?: () => void;
  formatConnectionSnapshot: (snapshot: ConnectionSnapshotPayload) => Promise<string> | string;
};

export type GatewayProxy = ReturnType<typeof createGatewayProxy>;

type TransportServerOptions = { tunnels: TunnelAuthorizer; upstreamPorts?: Record<string, number> };

export function createGatewayProxy({
  upstreamHost,
  ports,
  blocklist,
  logger,
  trustCloudflareHeaders = 'auto',
  trustProxy,
  logTraffic = true,
  tunnelDiagnostics = false,
  onDiagnosticsChange,
  formatConnectionSnapshot,
}: GatewayProxyOptions) {
  const routes = new Map<string, string>(
    lodash.map(lodash.toPairs(ports), ([protocol, port]) => [
      `/${protocol}`,
      `http://${upstreamHost}:${parsePort(port, `/${protocol} upstream port`)}`,
    ]),
  );
  const sockets: SocketRecords = new Map();
  const tunnelSockets: TunnelSocketsMap = new Map();
  const wsConnections = new WeakMap<IncomingMessage, TransportConnection>();
  const measurements = new WeakMap<TransportConnection, TrafficMeasurement>();
  const protocolMeters = (): Map<string, TrafficMeter> =>
    new Map(lodash.map(protocols, (protocol): [string, TrafficMeter] => [protocol, createTrafficMeter()]));
  const grpcTraffic = logTraffic ? protocolMeters() : null;
  const transportTraffic: Map<string, Map<string, TrafficMeter>> | null = logTraffic ? new Map() : null;
  function transportMeters(transport: string): Map<string, TrafficMeter> | null {
    if (!transportTraffic) return null;
    const meters = protocolMeters();
    transportTraffic.set(transport, meters);
    return meters;
  }
  const proxy = httpProxy.createProxyServer({ ws: true, xfwd: true, changeOrigin: false });
  const diagnostics = createTunnelDiagnostics({ enabled: tunnelDiagnostics, logger, onChange: onDiagnosticsChange });
  let stopUpstreamTraffic: (() => void) | undefined;
  let stopEventLoopDiagnostics: (() => void) | undefined;
  let grpcGateway: ReturnType<typeof createGrpcGateway> | undefined;
  let httpUpgradeGateway: ReturnType<typeof createHttpUpgradeGateway> | undefined;
  let xhttpGateway: ReturnType<typeof createXhttpGateway> | undefined;

  proxy.on('proxyReqWs', (request, incomingRequest) => {
    wsConnections.get(incomingRequest)?.diagnostics?.request(request);
  });

  proxy.on('error', (error, request, response) => {
    const connection = wsConnections.get(request);
    if (connection?.blocked) return;
    connection?.diagnostics?.proxyError(error);
    connection?.fail();
    logger.error({ ...connection?.client, err: error }, 'Gateway proxy error');
    if ('writeHead' in response) {
      if (!response.headersSent) response.writeHead(502);
      response.end('Bad Gateway\n');
    } else {
      response.destroy();
    }
  });

  return {
    diagnosticsSnapshot: diagnostics.snapshot,
    transportSnapshot: () => ({
      trackedSockets: sockets.size,
      tunnelGroups: tunnelSockets.size,
      grpc: grpcGateway?.stats() ?? { sessions: 0 },
      httpUpgrade: httpUpgradeGateway?.stats() ?? { sockets: 0 },
      xhttp: xhttpGateway?.stats() ?? { sessions: 0, packets: 0, bufferedBytes: 0 },
    }),
    disconnectTunnel: (id: string, reason?: string, transport?: string, protocol?: string) =>
      disconnectTunnelSockets(tunnelSockets, id, reason, transport, protocol),
    listTunnelIps: (id: string): string[] => lodash.sortBy([...activeTunnelIps(tunnelSockets, id)]),
    blocklist: {
      list: blocklist.list,
      async block(value: unknown): Promise<string> {
        const ip = await blocklist.block(value);
        let disconnected = 0;
        for (const [socket, connection] of sockets) {
          if (connection?.client.ip === ip && !socket.destroyed) {
            connection.blocked = true;
            connection.diagnostics?.gatewayClose(CLOSE_REASON.IP_BLOCKED);
            socket.destroy();
            disconnected += 1;
          }
        }
        logger.warn({ ip, disconnected }, 'Gateway IP blocked');
        return ip;
      },
      async unblock(value: unknown): Promise<string> {
        const ip = await blocklist.unblock(value);
        logger.info({ ip }, 'Gateway IP unblocked');
        return ip;
      },
    },
    createHandler: (
      app: RequestHandler,
      { tunnels }: { tunnels?: GatewayHandlerOptions['tunnels'] } = {},
    ): ReturnType<typeof createGatewayHandler> =>
      createGatewayHandler({
        app,
        routes,
        blocklist,
        tunnels,
        logger,
        trustProxy,
        trustCloudflareHeaders,
      }),
    createGrpcServer({ tunnels, upstreamPorts }: TransportServerOptions) {
      grpcGateway = createGrpcGateway({
        upstreamHost,
        upstreamPorts,
        tunnels,
        sockets,
        tunnelSockets,
        blocklist,
        logger,
        diagnostics,
        trustProxy,
        trustCloudflareHeaders,
        traffic: grpcTraffic,
        measurements,
      });
      return grpcGateway.server;
    },
    createHttpUpgradeServer({ tunnels, upstreamPorts }: TransportServerOptions) {
      httpUpgradeGateway = createHttpUpgradeGateway({
        upstreamHost,
        upstreamPorts,
        tunnels,
        sockets,
        tunnelSockets,
        blocklist,
        logger,
        diagnostics,
        trustProxy,
        trustCloudflareHeaders,
        traffic: transportMeters(TRANSPORT.HTTPUPGRADE),
        measurements,
      });
      return httpUpgradeGateway.server;
    },
    createXhttpServer({ tunnels, upstreamPorts }: TransportServerOptions) {
      xhttpGateway = createXhttpGateway({
        upstreamHost,
        upstreamPorts,
        tunnels,
        sockets,
        tunnelSockets,
        blocklist,
        logger,
        diagnostics,
        trustProxy,
        trustCloudflareHeaders,
        traffic: transportMeters(TRANSPORT.XHTTP),
        measurements,
      });
      return xhttpGateway.server;
    },
    attach(server: HttpServer, { tunnels }: { tunnels: TunnelAuthorizer }) {
      stopEventLoopDiagnostics = diagnostics.watchEventLoop();
      if (logTraffic) {
        stopUpstreamTraffic = logUpstreamTraffic(proxy, logger, routes.keys(), {
          tunnelSockets,
          wsConnections,
          measurements,
          grpcTraffic,
          transportTraffic,
          formatSnapshot: formatConnectionSnapshot,
        });
      }
      server.on(
        'upgrade',
        createTunnelHandler({
          tunnels,
          routes,
          blocklist,
          logger,
          sockets,
          tunnelSockets,
          wsConnections,
          proxy,
          trustCloudflareHeaders,
          trustProxy,
          diagnostics,
        }),
      );
      server.on('connection', (socket: Socket) => {
        sockets.set(socket, null);
        socket.once('close', () => sockets.delete(socket));
      });
    },
    stop() {
      stopUpstreamTraffic?.();
      stopEventLoopDiagnostics?.();
      for (const [socket, connection] of sockets) {
        connection?.diagnostics?.gatewayClose(CLOSE_REASON.GATEWAY_SHUTDOWN);
        socket.destroy();
      }
      grpcGateway?.stop();
      httpUpgradeGateway?.stop();
      xhttpGateway?.stop();
    },
    close() {
      proxy.close();
    },
  };
}
