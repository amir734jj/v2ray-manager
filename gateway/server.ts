import { createServer } from 'node:http';
import { createGatewayApp } from './app.ts';
import { readGatewayPort } from './config';
import { createDatabase, createResourceHistory } from './database';
import { createGatewayProxy } from './proxy';
import {
  createGatewayLogger,
  startResourceRecording,
  stopResourceRecording,
  attachRealtime,
  createIpDetails,
  gatewayEvents,
  createConnectionService,
  createV2rayApi,
  tunnelActivitySnapshot,
  registerTransport,
  createDestinationSummary,
  discoverTrustedProxies,
  protocolPorts,
} from './services';

const logger = createGatewayLogger();
const ipDetails = createIpDetails({ logger, onChange: () => gatewayEvents.emit('status') });

const listenPort = readGatewayPort('GATEWAY_PORT');
const grpcHost = process.env.V2RAY_GRPC_HOST || undefined;
const grpcPort = readGatewayPort('GATEWAY_GRPC_PORT');
if (grpcHost && grpcPort === listenPort) throw new Error('GATEWAY_GRPC_PORT must differ from GATEWAY_PORT');
const httpUpgradeHost = process.env.V2RAY_HTTPUPGRADE_HOST || undefined;
const httpUpgradePort = readGatewayPort('GATEWAY_HTTPUPGRADE_PORT');
const xhttpHost = process.env.V2RAY_XHTTP_HOST || undefined;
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
const upstreamHost = process.env.V2RAY_UPSTREAM_HOST ?? 'v2ray';
const trustCloudflareHeaders = process.env.GATEWAY_TRUST_CLOUDFLARE_HEADERS ?? 'auto';
if (!['auto', 'true', 'false'].includes(trustCloudflareHeaders)) {
  throw new Error('GATEWAY_TRUST_CLOUDFLARE_HEADERS must be auto, true or false');
}
const secureCookies = process.env.GATEWAY_SECURE_COOKIES ?? 'true';
if (!['true', 'false'].includes(secureCookies)) {
  throw new Error('GATEWAY_SECURE_COOKIES must be true or false');
}
const tunnelDiagnostics = process.env.GATEWAY_TUNNEL_DIAGNOSTICS ?? 'false';
if (!['true', 'false'].includes(tunnelDiagnostics)) {
  throw new Error('GATEWAY_TUNNEL_DIAGNOSTICS must be true or false');
}
const {
  blocklist: storedBlocklist,
  accounts,
  connections,
  close: closeDatabase,
} = await createDatabase(process.env.DATABASE_URL);
let resourceHistory;
try {
  resourceHistory = await createResourceHistory(process.env.GATEWAY_METRICS_PATH ?? './data/resource-history');
} catch (error) {
  await closeDatabase();
  throw error;
}
startResourceRecording(resourceHistory, logger);
const destinationSummary = createDestinationSummary({ logger, classify: resourceHistory.classify });
let shuttingDown = false;
let gatewayProxy;
let proxyDiscovery;
let tunnels;
let grpcServer;
let httpUpgradeServer;
let xhttpServer;
try {
  proxyDiscovery = await discoverTrustedProxies(logger);
  gatewayProxy = createGatewayProxy({
    upstreamHost,
    ports: {
      ...protocolPorts,
      vless: process.env.V2RAY_VLESS_PORT ?? '53217',
      vmess: process.env.V2RAY_VMESS_PORT ?? '53218',
      trojan: process.env.V2RAY_TROJAN_PORT ?? '53219',
    },
    blocklist: storedBlocklist,
    logger,
    trustCloudflareHeaders: trustCloudflareHeaders === 'auto' ? 'auto' : trustCloudflareHeaders === 'true',
    trustProxy: proxyDiscovery.trustProxy,
    logTraffic: true,
    tunnelDiagnostics: tunnelDiagnostics === 'true',
    onDiagnosticsChange: () => gatewayEvents.emit('status'),
    formatConnectionSnapshot: resourceHistory.formatConnectionSnapshot,
  });
  tunnels = createConnectionService({
    connections,
    api: createV2rayApi(process.env.V2RAY_API_ADDRESS ?? `${upstreamHost}:10085`),
    host: process.env.V2RAY_HOST,
    grpcHost,
    httpUpgradeHost,
    xhttpHost,
    logger,
    onChange: () => gatewayEvents.emit('connections'),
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

const app = createGatewayApp({
  logger,
  accounts,
  tunnels,
  resourceHistory,
  ipDetails,
  secureCookies: secureCookies === 'true',
  blocklist: gatewayProxy.blocklist,
  diagnostics: gatewayProxy.diagnosticsSnapshot,
});
const server = createServer(gatewayProxy.createHandler(app, { tunnels }));
gatewayProxy.attach(server, { tunnels });

attachRealtime(server, {
  accounts,
  tunnels,
  blocklist: storedBlocklist,
  secureCookies: secureCookies === 'true',
  logger,
  ipDetails,
  diagnostics: gatewayProxy.diagnosticsSnapshot,
});

function serverError(error) {
  logger.error({ err: error }, 'Gateway server error');
  process.exitCode = 1;
  shutdown();
}
server.on('error', serverError);
if (grpcHost) {
  grpcServer = gatewayProxy.createGrpcServer({ tunnels });
  grpcServer.on('error', serverError);
  grpcServer.listen(grpcPort, '0.0.0.0', () => {
    logger.info({ transport: 'grpc', port: grpcPort }, `gRPC gateway listening on port ${grpcPort}`);
  });
}
if (httpUpgradeHost) {
  registerTransport('httpupgrade');
  httpUpgradeServer = gatewayProxy.createHttpUpgradeServer({ tunnels });
  httpUpgradeServer.on('error', serverError);
  httpUpgradeServer.listen(httpUpgradePort, '0.0.0.0', () => {
    logger.info(
      { transport: 'httpupgrade', port: httpUpgradePort },
      `HTTPUpgrade gateway listening on port ${httpUpgradePort}`,
    );
  });
}
if (xhttpHost) {
  registerTransport('xhttp');
  xhttpServer = gatewayProxy.createXhttpServer({ tunnels });
  xhttpServer.on('error', serverError);
  xhttpServer.listen(xhttpPort, '0.0.0.0', () => {
    logger.info({ transport: 'xhttp', port: xhttpPort }, `XHTTP gateway listening on port ${xhttpPort}`);
  });
}

server.listen(listenPort, '0.0.0.0', () => {
  logger.info({ transport: 'ws', port: listenPort }, `WebSocket gateway listening on port ${listenPort}`);
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  proxyDiscovery?.close();
  gatewayProxy?.stop();
  await Promise.all(
    [server, grpcServer, httpUpgradeServer, xhttpServer].filter(Boolean).map(
      (listener) =>
        new Promise((resolve) => {
          listener.close((error) => {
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
