import { randomInt, randomUUID } from 'node:crypto';
import { constants, createServer } from 'node:http2';
import { createConnection } from 'node:net';
import { xhttpProtocolPorts } from '@v2ray-manager/generator';
import { clientAddress } from '../services/client-ip.js';
import { parsePort } from '../services/config.js';
import { MAX_USER_AGENT_LENGTH, trackConnection } from '../services/status.js';
import { parseTunnelPath } from './paths.js';
import { checkTunnelIp, trackTunnelSocket } from './sockets.js';

function reject(stream, status) {
  if (stream.closed || stream.destroyed) return;
  if (stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  else {
    stream.respond({ ':status': status }, { endStream: true });
    stream.resume();
  }
}

export function createXhttpGateway({
  upstreamHost, upstreamPorts = xhttpProtocolPorts, tunnels, sockets, tunnelSockets, blocklist, logger,
  diagnostics, trustProxy, trustCloudflareHeaders, traffic, measurements,
}) {
  const server = createServer();
  const sessions = new Set();
  server.on('session', session => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
    session.on('error', error => logger.warn({ errorCode: error.code }, 'Gateway XHTTP session error'));
  });
  server.on('sessionError', error => logger.warn({ errorCode: error.code }, 'Gateway XHTTP session rejected'));
  server.on('stream', (stream, headers) => {
    const attempt = { connectionId: randomUUID(), transport: 'xhttp' };
    let upstream;
    let timer;
    let connection;
    let uploadBytes = 0;
    let downloadBytes = 0;
    stream.on('error', error => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: error.code }, 'Gateway XHTTP client stream error');
    });
    stream.once('close', () => {
      clearTimeout(timer);
      upstream?.destroy();
    });
    try {
      const requestPath = headers[':path']?.split('?', 1)[0] ?? '';
      if (headers[':method'] === 'GET' && requestPath === '/healthz') {
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        stream.end('ok\n');
        return;
      }
      const path = requestPath.endsWith('/') ? requestPath.slice(0, -1) : requestPath;
      const parsed = parseTunnelPath(path);
      if (!parsed || headers[':method'] !== 'POST') {
        diagnostics.rejected(attempt, 404, 'unknown_xhttp_tunnel');
        reject(stream, 404);
        return;
      }
      attempt.protocol = parsed.protocol;
      const tunnel = tunnels.authorize(path, 'xhttp');
      if (!tunnel) {
        diagnostics.rejected(attempt, 403, 'credential_unavailable');
        reject(stream, 403);
        return;
      }
      const socket = stream.session.socket;
      const metadata = clientAddress({ headers, socket }, { trustProxy, trustCloudflareHeaders, logger });
      Object.assign(attempt, metadata, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);

      const tracked = {
        get bytesRead() { return uploadBytes; },
        get bytesWritten() { return downloadBytes; },
        get destroyed() { return stream.destroyed || stream.closed; },
        remoteAddress: socket.remoteAddress,
        once: stream.once.bind(stream),
        destroy: () => stream.close(constants.NGHTTP2_CANCEL),
      };
      const userAgent = headers['user-agent'];
      const client = {
        ...attempt, connectedAt: new Date().toISOString(),
        userAgent: typeof userAgent === 'string' ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : 'Unknown',
      };
      connection = {
        client, blocked: false,
        fail: trackConnection('xhttp', tunnel.protocol, tracked, client),
        diagnostics: diagnostics.track(tracked, client, 0, 200),
      };
      const meter = traffic?.get(tunnel.protocol);
      if (meter) measurements.set(connection, meter.track(tracked, 0, true));
      sockets.set(tracked, connection);
      stream.once('close', () => sockets.delete(tracked));
      trackTunnelSocket(tunnelSockets, tracked, connection);

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'XHTTP upstream port');
      upstream = createConnection({ host: upstreamHost, port, allowHalfOpen: true });
      upstream.on('error', error => {
        if (tracked.destroyed || connection.blocked) return;
        connection.fail();
        connection.diagnostics?.proxyError(error);
        logger.error({ ...attempt, errorCode: error.code }, 'Gateway XHTTP upstream failed');
        reject(stream, 502);
      });
      timer = setTimeout(() => upstream.destroy(Object.assign(new Error('XHTTP upstream connect timed out'), {
        code: 'ETIMEDOUT',
      })), 5000);
      timer.unref();
      upstream.once('connect', () => {
        clearTimeout(timer);
        if (tracked.destroyed) return;
        connection.diagnostics?.handshake(200);
        stream.respond({
          ':status': 200,
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          'x-padding': 'X'.repeat(randomInt(100, 1001)),
        });
        stream.on('data', chunk => { uploadBytes += chunk.length; });
        upstream.on('data', chunk => { downloadBytes += chunk.length; });
        stream.pipe(upstream);
        upstream.pipe(stream);
      });
    } catch (error) {
      const status = error.reason ? error.status : 503;
      const details = { activeIpCount: error.activeIpCount, maxConcurrentIps: error.maxConcurrentIps };
      diagnostics.rejected(attempt, status, error.reason ?? 'authorization_or_proxy_failure', details);
      if (error.reason) logger.warn({ ...attempt, ...details }, error.message);
      else logger.error({ ...attempt, errorCode: error.code }, 'Gateway XHTTP authorization or proxy failed');
      connection?.fail();
      reject(stream, status);
      upstream?.destroy();
    }
  });
  return {
    server,
    stop() {
      for (const session of sessions) session.destroy();
    },
  };
}
