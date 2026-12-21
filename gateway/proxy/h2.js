import { connect, createServer, constants } from 'node:http2';
import { randomUUID } from 'node:crypto';
import { h2ProtocolPorts } from '@v2ray-manager/generator';
import { parsePort } from '../services/config.js';
import { clientAddress } from '../services/client-ip.js';
import { MAX_USER_AGENT_LENGTH, trackConnection } from '../services/status.js';
import { parseTunnelPath } from './paths.js';
import { checkTunnelIp, trackTunnelSocket } from './sockets.js';

function reject(stream, status) {
  if (stream.destroyed || stream.closed) return;
  if (stream.headersSent) {
    stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    return;
  }
  stream.respond({ ':status': status, 'cache-control': 'no-store' }, { endStream: true });
}

export function createH2Gateway({
  upstreamHost, upstreamPorts = h2ProtocolPorts, tunnels, sockets, tunnelSockets, blocklist, logger, diagnostics, trustProxy, trustCloudflareHeaders,
  traffic, measurements,
}) {
  const server = createServer();
  const sessions = new Set();
  server.on('session', session => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
    session.on('error', error => logger.warn({ errorCode: error.code }, 'Gateway HTTP/2 session error'));
  });
  server.on('sessionError', error => logger.warn({ errorCode: error.code }, 'Gateway HTTP/2 session rejected'));
  server.on('stream', (stream, headers) => {
    let connection;
    let upstreamSession;
    let upstream;
    let timer;
    let uploadBytes = 0;
    let downloadBytes = 0;
    let failed = false;
    const attempt = { connectionId: randomUUID(), transport: 'h2' };

    function fail(error) {
      if (failed || stream.destroyed || stream.closed || connection?.blocked) return;
      failed = true;
      clearTimeout(timer);
      connection?.fail();
      connection?.diagnostics?.proxyError(error);
      logger.error({ ...attempt, errorCode: error.code }, 'Gateway HTTP/2 upstream failed');
      reject(stream, 502);
      upstreamSession?.destroy();
    }

    stream.on('error', error => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: error.code }, 'Gateway HTTP/2 client stream error');
    });
    stream.once('close', () => {
      clearTimeout(timer);
      upstreamSession?.destroy();
    });
    try {
      const path = new URL(headers[':path'] ?? '/', 'http://localhost').pathname;
      if (headers[':method'] === 'GET' && path === '/healthz') {
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        stream.end('ok\n');
        return;
      }
      const parsed = parseTunnelPath(path);
      if (!parsed || !['PUT', 'POST'].includes(headers[':method'])) {
        diagnostics.rejected(attempt, 404, 'unknown_h2_tunnel');
        reject(stream, 404);
        return;
      }
      attempt.protocol = parsed.protocol;
      const tunnel = tunnels.authorize(path, 'h2');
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
        fail: trackConnection('h2', tunnel.protocol, tracked, client),
        diagnostics: diagnostics.track(tracked, client, 0, 200),
      };
      const meter = traffic?.get(tunnel.protocol);
      if (meter) measurements.set(connection, meter.track(tracked, 0, true));
      sockets.set(tracked, connection);
      stream.once('close', () => sockets.delete(tracked));
      trackTunnelSocket(tunnelSockets, tracked, connection);

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'HTTP/2 upstream port');
      upstreamSession = connect(`http://${upstreamHost}:${port}`);
      upstreamSession.on('error', fail);
      upstream = upstreamSession.request({ ':method': headers[':method'], ':path': `/${tunnel.protocol}` });
      timer = setTimeout(() => fail(Object.assign(new Error('HTTP/2 upstream handshake timed out'), {
        code: 'ETIMEDOUT',
      })), 5000);
      timer.unref();
      upstream.on('response', response => {
        clearTimeout(timer);
        if (stream.destroyed || stream.closed) return;
        connection.diagnostics?.handshake(response[':status']);
        stream.respond({ ':status': response[':status'], 'cache-control': 'no-store' });
      });
      upstream.on('error', fail);
      upstream.once('close', () => {
        if (!upstream.readableEnded) fail(Object.assign(new Error('HTTP/2 upstream closed early'), {
          code: 'ERR_H2_UPSTREAM_CLOSED',
        }));
        else upstreamSession?.close();
      });
      upstream.on('end', () => {
        if (stream.destroyed || stream.closed || failed) return;
        stream.end();
        // Node queues the final DATA frame with setImmediate; close after it.
        setImmediate(() => {
          if (!stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_NO_ERROR);
        });
        upstreamSession?.close();
      });
      stream.on('data', chunk => { uploadBytes += chunk.length; });
      upstream.on('data', chunk => { downloadBytes += chunk.length; });
      stream.pipe(upstream);
      upstream.pipe(stream, { end: false });
    } catch (error) {
      clearTimeout(timer);
      const status = error.reason ? error.status : 503;
      const details = { activeIpCount: error.activeIpCount, maxConcurrentIps: error.maxConcurrentIps };
      diagnostics.rejected(attempt, status, error.reason ?? 'authorization_or_proxy_failure', details);
      if (error.reason) logger.warn({ ...attempt, ...details }, error.message);
      else logger.error({ ...attempt, errorCode: error.code }, 'Gateway HTTP/2 authorization or proxy failed');
      connection?.fail();
      reject(stream, status);
      upstreamSession?.destroy();
    }
  });
  return {
    server,
    stop() {
      for (const session of sessions) session.destroy();
    },
  };
}
