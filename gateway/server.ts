import { createServer, type Server as HttpServer } from 'node:http';
import { memoryUsage } from 'node:process';
import type { Http2Server } from 'node:http2';
import lodash from 'lodash';
import { createGatewayApp } from './index.ts';
import { readGatewayPort, staticConfig } from './config';
import { loadGatewayEnv } from './schema';
import { createDatabase, createResourceHistory } from './database';
import { createGatewayProxy, type GatewayProxy } from './proxy';
import type { ConnectionService, ResourceHistory } from './types';
import { GATEWAY_EVENT, PROTOCOL, TRANSPORT } from './shared';
import {
  createGatewayLogger,
  startResourceRecording,
  stopResourceRecording,
  attachRealtime,
  createIpDetails,
  gatewayEvents,
  createConnectionService,
  tunnelActivitySnapshot,
  registerTransport,
  createDestinationSummary,
  discoverTrustedProxies,
  protocolPorts,
} from './services';
import { createV2rayApi } from './v2ray-api';
import { createDestinationClassifierWorker } from './background';

const logger = createGatewayLogger();
const ipDetails = createIpDetails({ logger, onChange: () => gatewayEvents.emit(GATEWAY_EVENT.STATUS) });

const { grpcHost, httpUpgradeHost, xhttpHost, upstreamHost, trustCloudflareHeaders, secureCookies, tunnelDiagnostics } =
  loadGatewayEnv();
const listenPort = readGatewayPort('GATEWAY_PORT');
const grpcPort = readGatewayPort('GATEWAY_GRPC_PORT');
if (grpcHost && grpcPort === listenPort) throw new Error('GATEWAY_GRPC_PORT must differ from GATEWAY_PORT');
const httpUpgradePort = readGatewayPort('GATEWAY_HTTPUPGRADE_PORT');
const xhttpPort = readGatewayPort('GATEWAY_XHTTP_PORT');
if (httpUpgradeHost && httpUpgradePort === listenPort) {
  throw new Error('GATEWAY_HTTPUPGRADE_PORT must differ from GATEWAY_PORT');
}
if (httpUpgradeHost && grpcHost && httpUpgradePort === grpcPort) {
  throw new Error('GATEWAY_HTTPUPGRADE_PORT must differ from GATEWAY_GRPC_PORT');
}
if (xhttpHost) {
  for (const [name, port] of [
    ['GATEWAY_PORT', listenPort],
    ...(grpcHost ? [['GATEWAY_GRPC_PORT', grpcPort]] : []),
    ...(httpUpgradeHost ? [['GATEWAY_HTTPUPGRADE_PORT', httpUpgradePort]] : []),
  ]) {
    if (xhttpPort === port) throw new Error(`GATEWAY_XHTTP_PORT must differ from ${name}`);
  }
}
const {
  blocklist: storedBlocklist,
  accounts,
  connections,
  close: closeDatabase,
} = await createDatabase(process.env.DATABASE_URL);
let resourceHistory: ResourceHistory;
try {
  resourceHistory = await createResourceHistory(process.env.GATEWAY_METRICS_PATH ?? './data/resource-history');
} catch (error) {
  await closeDatabase();
  throw error;
}
startResourceRecording(resourceHistory, logger);
const destinationClassifier = createDestinationClassifierWorker();
const destinationSummary = createDestinationSummary({ logger, classify: destinationClassifier.summarize });
let shuttingDown = false;
let proxyDiscovery: Awaited<ReturnType<typeof discoverTrustedProxies>> | undefined;
let gatewayProxy: GatewayProxy | undefined;
let tunnels: ConnectionService | undefined;
const listeners: (HttpServer | Http2Server)[] = [];
try {
  proxyDiscovery = await discoverTrustedProxies(logger);
  gatewayProxy = createGatewayProxy({
    upstreamHost,
    ports: {
      ...protocolPorts,
      [PROTOCOL.VLESS]: process.env.V2RAY_VLESS_PORT ?? staticConfig.upstream.ports.ws[PROTOCOL.VLESS],
      [PROTOCOL.VMESS]: process.env.V2RAY_VMESS_PORT ?? staticConfig.upstream.ports.ws[PROTOCOL.VMESS],
      [PROTOCOL.TROJAN]: process.env.V2RAY_TROJAN_PORT ?? staticConfig.upstream.ports.ws[PROTOCOL.TROJAN],
    },
    blocklist: storedBlocklist,
    logger,
    trustCloudflareHeaders,
    trustProxy: proxyDiscovery.trustProxy,
    logTraffic: true,
    tunnelDiagnostics,
    onDiagnosticsChange: () => gatewayEvents.emit(GATEWAY_EVENT.STATUS),
    formatConnectionSnapshot: resourceHistory.formatConnectionSnapshot,
  });
  tunnels = createConnectionService({
    connections,
    api: createV2rayApi(process.env.V2RAY_API_ADDRESS ?? `${upstreamHost}:${staticConfig.upstream.apiPort}`),
    host: process.env.V2RAY_HOST,
    grpcHost,
    httpUpgradeHost,
    xhttpHost,
    logger,
    onChange: () => gatewayEvents.emit(GATEWAY_EVENT.CONNECTIONS),
    disconnect: gatewayProxy.disconnectTunnel,
    listIps: gatewayProxy.listTunnelIps,
    trafficUsage: resourceHistory.trafficUsage,
    subscriptionActivity: resourceHistory.subscriptionActivity,
    destinations: resourceHistory.destinations,
    destinationSummary,
    activitySnapshot: tunnelActivitySnapshot,
  });
  await tunnels.start();
} catch (error) {
  await shutdown();
  throw error;
}
if (!proxyDiscovery || !gatewayProxy || !tunnels) throw new Error('Gateway failed to start');
const proxy = gatewayProxy;
const connectionService = tunnels;
let previousRssBytes: number | null = null;
let memoryDiagnosticsTimer: ReturnType<typeof setInterval> | undefined;

function logMemoryDiagnostics() {
  const memory = memoryUsage();
  const rssGrowthBytes = previousRssBytes === null ? 0 : memory.rss - previousRssBytes;
  previousRssBytes = memory.rss;
  logger.info(
    {
      memory: {
        rssBytes: memory.rss,
        rssGrowthBytes,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
      },
      transport: proxy.transportSnapshot(),
    },
    'Gateway memory and transport diagnostics',
  );
}

memoryDiagnosticsTimer = setInterval(logMemoryDiagnostics, 60_000);
memoryDiagnosticsTimer.unref();
logMemoryDiagnostics();

const app = createGatewayApp({
  logger,
  accounts,
  tunnels: connectionService,
  resourceHistory,
  ipDetails,
  secureCookies,
  blocklist: proxy.blocklist,
  diagnostics: () => ({
    ...proxy.diagnosticsSnapshot(),
    transportMemory: proxy.transportSnapshot(),
  }),
});
const server = createServer(proxy.createHandler(app, { tunnels: connectionService }));
listeners.push(server);
proxy.attach(server, { tunnels: connectionService });

attachRealtime(server, {
  accounts,
  tunnels: connectionService,
  blocklist: storedBlocklist,
  secureCookies,
  logger,
  ipDetails,
  diagnostics: () => ({
    ...proxy.diagnosticsSnapshot(),
    transportMemory: proxy.transportSnapshot(),
  }),
});

function serverError(error: Error) {
  logger.error({ err: error }, 'Gateway server error');
  process.exitCode = 1;
  shutdown();
}
server.on('error', serverError);
if (grpcHost) {
  const grpcServer = proxy.createGrpcServer({ tunnels: connectionService });
  listeners.push(grpcServer);
  grpcServer.on('error', serverError);
  grpcServer.listen(grpcPort, '0.0.0.0', () => {
    logger.info({ transport: TRANSPORT.GRPC, port: grpcPort }, `gRPC gateway listening on port ${grpcPort}`);
  });
}
if (httpUpgradeHost) {
  registerTransport(TRANSPORT.HTTPUPGRADE);
  const httpUpgradeServer = proxy.createHttpUpgradeServer({ tunnels: connectionService });
  listeners.push(httpUpgradeServer);
  httpUpgradeServer.on('error', serverError);
  httpUpgradeServer.listen(httpUpgradePort, '0.0.0.0', () => {
    logger.info(
      { transport: TRANSPORT.HTTPUPGRADE, port: httpUpgradePort },
      `HTTPUpgrade gateway listening on port ${httpUpgradePort}`,
    );
  });
}
if (xhttpHost) {
  registerTransport(TRANSPORT.XHTTP);
  const xhttpServer = proxy.createXhttpServer({ tunnels: connectionService });
  listeners.push(xhttpServer);
  xhttpServer.on('error', serverError);
  xhttpServer.listen(xhttpPort, '0.0.0.0', () => {
    logger.info({ transport: TRANSPORT.XHTTP, port: xhttpPort }, `XHTTP gateway listening on port ${xhttpPort}`);
  });
}

server.listen(listenPort, '0.0.0.0', () => {
  logger.info({ transport: TRANSPORT.WS, port: listenPort }, `WebSocket gateway listening on port ${listenPort}`);
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (memoryDiagnosticsTimer) {
    clearInterval(memoryDiagnosticsTimer);
    memoryDiagnosticsTimer = undefined;
  }
  proxyDiscovery?.close();
  gatewayProxy?.stop();
  await Promise.all(
    lodash.map(
      listeners,
      (listener) =>
        new Promise<void>((resolve) => {
          listener.close((error?: Error) => {
            if (error) {
              logger.error({ err: error }, 'Gateway shutdown error');
              process.exitCode = 1;
            }
            resolve();
          });
        }),
    ),
  );
  gatewayProxy?.close();
  await stopResourceRecording();
  try {
    await tunnels?.close();
  } catch (error) {
    logger.error({ err: error }, 'Tunnel management shutdown error');
    process.exitCode = 1;
  }
  await destinationClassifier.close().catch(() => {});
  try {
    await resourceHistory.close();
  } catch (historyError) {
    logger.error({ err: historyError }, 'Gateway resource history shutdown error');
    process.exitCode = 1;
  }
  try {
    await closeDatabase();
  } catch (databaseError) {
    logger.error({ err: databaseError }, 'Gateway PostgreSQL shutdown error');
    process.exitCode = 1;
  }
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
