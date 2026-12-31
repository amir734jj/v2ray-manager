import lodash from 'lodash';
import { createTrafficMeter, formatLogText } from '../services';

export function logUpstreamTraffic(
  proxy,
  logger,
  paths,
  { tunnelSockets, wsConnections, measurements = new WeakMap(), grpcTraffic, transportTraffic, formatSnapshot },
) {
  const meters = new Map(lodash.map([...paths], (path) => [path, createTrafficMeter({ upstream: true })]));
  let formatting = false;
  let pendingSnapshot = null;
  let lagging = false;
  let stopped = false;

  function formatted(snapshot) {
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

  function format(snapshot) {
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
  const onRequest = (request, incomingRequest) => {
    const traffic = meters.get(incomingRequest.url);
    if (!traffic) throw new Error('Unknown upstream traffic route');
    // Measure before the handshake is written, including failed upstream attempts.
    request.once('socket', (socket) => {
      const measurement = traffic.track(socket, 0, true);
      const connection = wsConnections.get(incomingRequest);
      if (connection) measurements.set(connection, measurement);
    });
  };
  proxy.on('proxyReqWs', onRequest);
  const timer = setInterval(() => {
    const protocols = [];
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
    const groups = new Map();
    const subscriptions = new Set();
    const ips = new Set();
    for (const [id, sockets] of tunnelSockets) {
      for (const [socket, connection] of sockets) {
        if (!socket.destroyed && !connection.blocked) {
          const { ip, protocol, subscriptionName } = connection.client;
          const { transport } = connection.client;
          const label =
            transport === 'grpc' || transportTraffic?.has(transport) ? `${protocol}/${transport}` : protocol;
          const key = `${id}:${ip}`;
          if (!groups.has(key)) {
            groups.set(key, {
              subscription: subscriptionName ? formatLogText(subscriptionName) : 'Unnamed subscription',
              ip: ip ?? 'unknown',
              protocols: new Set(),
              tunnels: 0,
              sampled: 0,
              upload: 0,
              download: 0,
            });
          }
          const group = groups.get(key);
          group.protocols.add(label);
          group.tunnels += 1;
          subscriptions.add(id);
          if (ip) ips.add(ip);
          const stats = protocols.find((row) => row.protocol === label);
          if (stats) stats.tunnels += 1;
          const measurement = measurements.get(connection)?.snapshot();
          if (measurement?.intervalSeconds != null) {
            group.sampled += 1;
            group.upload += measurement.uploadBytesPerSecond;
            group.download += measurement.downloadBytesPerSecond;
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
