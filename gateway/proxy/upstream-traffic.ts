import lodash from 'lodash';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { ProxyServer } from 'http-proxy-3';
import type { Logger } from 'pino';
import { createTrafficMeter, formatLogText, type TrafficMeter, type TrafficMeasurement } from '../services';
import type { ConnectionSnapshotPayload } from '../database';
import type { TransportConnection, TunnelSocketsMap } from './index.ts';
import { TRANSPORT, UNKNOWN } from '../shared';

export type UpstreamTrafficOptions = {
  tunnelSockets: TunnelSocketsMap;
  wsConnections: WeakMap<IncomingMessage, TransportConnection>;
  measurements?: WeakMap<TransportConnection, TrafficMeasurement>;
  grpcTraffic?: Map<string, TrafficMeter> | null;
  transportTraffic?: Map<string, Map<string, TrafficMeter>> | null;
  formatSnapshot: (snapshot: ConnectionSnapshotPayload) => Promise<string> | string;
};

type ConnectionGroup = {
  subscription: string;
  ip: string;
  protocols: Set<string>;
  tunnels: number;
  sampled: number;
  upload: number;
  download: number;
};

export function logUpstreamTraffic(
  proxy: ProxyServer,
  logger: Logger,
  paths: Iterable<string>,
  {
    tunnelSockets,
    wsConnections,
    measurements = new WeakMap(),
    grpcTraffic,
    transportTraffic,
    formatSnapshot,
  }: UpstreamTrafficOptions,
) {
  const meters = new Map<string, TrafficMeter>(
    lodash.map(Array.from(paths), (path): [string, TrafficMeter] => [path, createTrafficMeter({ upstream: true })]),
  );
  let formatting = false;
  let pendingSnapshot: ConnectionSnapshotPayload | null = null;
  let lagging = false;
  let stopped = false;

  function formatted(snapshot: ConnectionSnapshotPayload) {
    if (stopped) return;
    formatting = true;
    Promise.resolve()
      .then(() => formatSnapshot(snapshot))
      .then(
        (message) => {
          if (stopped) return;
          formatting = false;
          logger.info(message);
          const next = pendingSnapshot;
          pendingSnapshot = null;
          if (next) formatted(next);
          else lagging = false;
        },
        (error) => {
          if (stopped) return;
          formatting = false;
          pendingSnapshot = null;
          logger.error({ err: error }, 'Connection snapshot formatter failed; retrying on the next sample');
        },
      );
  }

  function format(snapshot: ConnectionSnapshotPayload) {
    if (formatting) {
      if (pendingSnapshot && !lagging) {
        logger.warn('Connection snapshot formatter is behind; intermediate snapshots are being coalesced');
        lagging = true;
      }
      pendingSnapshot = snapshot;
      return;
    }
    formatted(snapshot);
  }
  const onRequest = (request: ClientRequest, incomingRequest: IncomingMessage) => {
    const traffic = meters.get(incomingRequest.url ?? '');
    if (!traffic) throw new Error('Unknown upstream traffic route');
    // Measure before the handshake is written, including failed upstream attempts.
    request.once('socket', (socket) => {
      const measurement = traffic.track(socket, 0, true);
      const connection = wsConnections.get(incomingRequest);
      if (connection && measurement) measurements.set(connection, measurement);
    });
  };
  proxy.on('proxyReqWs', onRequest);
  const timer = setInterval(() => {
    const protocols: ConnectionSnapshotPayload['protocols'] = [];
    for (const [path, traffic] of meters) {
      traffic.sample();
      protocols.push({ protocol: path.slice(1), tunnels: 0, ...traffic.snapshot() });
    }
    if (grpcTraffic) {
      for (const [protocol, traffic] of grpcTraffic) {
        traffic.sample();
        protocols.push({ protocol: `${protocol}/grpc`, tunnels: 0, ...traffic.snapshot() });
      }
    }
    for (const [transport, transportMeters] of transportTraffic ?? []) {
      for (const [protocol, traffic] of transportMeters) {
        traffic.sample();
        protocols.push({ protocol: `${protocol}/${transport}`, tunnels: 0, ...traffic.snapshot() });
      }
    }
    const groups = new Map<string, ConnectionGroup>();
    const subscriptions = new Set<string>();
    const ips = new Set<string>();
    for (const [id, sockets] of tunnelSockets) {
      for (const [socket, connection] of sockets) {
        if (!socket.destroyed && !connection.blocked) {
          const { ip, protocol, subscriptionName } = connection.client;
          const { transport } = connection.client;
          const label =
            transport === TRANSPORT.GRPC || transportTraffic?.has(transport ?? '')
              ? `${protocol}/${transport}`
              : protocol;
          const key = `${id}:${ip}`;
          let group = groups.get(key);
          if (!group) {
            group = {
              subscription: subscriptionName ? formatLogText(subscriptionName) : 'Unnamed subscription',
              ip: ip ?? UNKNOWN,
              protocols: new Set(),
              tunnels: 0,
              sampled: 0,
              upload: 0,
              download: 0,
            };
            groups.set(key, group);
          }
          group.protocols.add(label ?? UNKNOWN);
          group.tunnels += 1;
          subscriptions.add(id);
          if (ip) ips.add(ip);
          const stats = lodash.find(protocols, (row) => row.protocol === label);
          if (stats) stats.tunnels += 1;
          const measurement = measurements.get(connection)?.snapshot();
          if (measurement?.intervalSeconds != null) {
            group.sampled += 1;
            group.upload += measurement.uploadBytesPerSecond ?? 0;
            group.download += measurement.downloadBytesPerSecond ?? 0;
          }
        }
      }
    }
    format({
      groups: [...groups.values()],
      protocols,
      subscriptionCount: subscriptions.size,
      ipCount: ips.size,
    });
  }, 60000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    proxy.off('proxyReqWs', onRequest);
    pendingSnapshot = null;
  };
}
