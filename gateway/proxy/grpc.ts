import { connect, createServer, constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import { randomUUID } from 'node:crypto';
import { parsePort } from '../config';
import { clientAddress, grpcProtocolPorts, MAX_USER_AGENT_LENGTH, protocols, trackConnection } from '../services';
import { checkTunnelIp, trackTunnelSocket } from './sockets.ts';

const tunnelPath = /^\/([a-z]+)-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/Tun$/;

function grpcStatus(status) {
  if (status === 403) return '7';
  if (status === 429) return '8';
  if (status === 404) return '12';
  return '14';
}

function reject(stream, status) {
  if (stream.destroyed || stream.closed) return;
  if (stream.headersSent) {
    stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    return;
  }
  stream.once('finish', () => {
    if (!stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_NO_ERROR);
  });
  stream.respond(
    {
      ':status': 200,
      'content-type': 'application/grpc',
      'grpc-status': grpcStatus(status),
    },
    { endStream: true },
  );
}

export function createGrpcGateway({
  upstreamHost,
  upstreamPorts = grpcProtocolPorts,
  tunnels,
  sockets,
  tunnelSockets,
  blocklist,
  logger,
  diagnostics,
  trustProxy,
  trustCloudflareHeaders,
  traffic,
  measurements,
}) {
  const server = createServer();
  const sessions = new Set();
  server.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
    session.on('error', (error) => logger.warn({ errorCode: error.code }, 'Gateway gRPC session error'));
  });
  server.on('sessionError', (error) => logger.warn({ errorCode: error.code }, 'Gateway gRPC session rejected'));
  server.on('stream', (stream, headers) => {
    let connection;
    let upstreamSession: ClientHttp2Session | undefined;
    let upstream: ClientHttp2Stream | undefined;
    let timer;
    let uploadBytes = 0;
    let downloadBytes = 0;
    let failed = false;
    const attempt = { connectionId: randomUUID(), transport: 'grpc' };

    function fail(error) {
      if (failed || stream.destroyed || stream.closed || connection?.blocked) return;
      failed = true;
      clearTimeout(timer);
      connection?.fail();
      connection?.diagnostics?.proxyError(error);
      logger.error({ ...attempt, errorCode: error.code }, 'Gateway gRPC upstream failed');
      reject(stream, 503);
      upstreamSession?.destroy();
    }

    stream.on('error', (error) => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: error.code }, 'Gateway gRPC client stream error');
    });
    stream.once('close', () => {
      clearTimeout(timer);
      upstreamSession?.destroy();
    });
    try {
      if (headers[':method'] === 'GET' && headers[':path'] === '/healthz') {
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        stream.end('ok\n');
        return;
      }
      const match = tunnelPath.exec(headers[':path']);
      if (
        !match ||
        !protocols.includes(match[1]) ||
        headers[':method'] !== 'POST' ||
        !/^application\/grpc(?:\+[^;]+)?(?:;|$)/.test(headers['content-type'] ?? '')
      ) {
        diagnostics.rejected(attempt, 404, 'unknown_grpc_tunnel');
        reject(stream, 404);
        return;
      }
      const [, protocol, tunnelId] = match;
      attempt.protocol = protocol;
      const tunnel = tunnels.authorize(`/${protocol}/${tunnelId}`, 'grpc');
      if (!tunnel) {
        diagnostics.rejected(attempt, 403, 'credential_unavailable');
        reject(stream, 403);
        return;
      }
      const { socket } = stream.session;
      const metadata = clientAddress({ headers, socket }, { trustProxy, trustCloudflareHeaders, logger });
      Object.assign(attempt, metadata, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);
      const tracked = {
        get bytesRead() {
          return uploadBytes;
        },
        get bytesWritten() {
          return downloadBytes;
        },
        get destroyed() {
          return stream.destroyed || stream.closed;
        },
        remoteAddress: socket.remoteAddress,
        once: stream.once.bind(stream),
        destroy: () => stream.close(constants.NGHTTP2_CANCEL),
      };
      const userAgent = headers['user-agent'];
      const client = {
        ...attempt,
        connectedAt: new Date().toISOString(),
        userAgent: typeof userAgent === 'string' ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : 'Unknown',
      };
      connection = {
        client,
        blocked: false,
        fail: trackConnection('grpc', tunnel.protocol, tracked, client),
        diagnostics: diagnostics.track(tracked, client, 0, 200),
      };
      const meter = traffic?.get(tunnel.protocol);
      if (meter) measurements.set(connection, meter.track(tracked, 0, true));
      sockets.set(tracked, connection);
      stream.once('close', () => sockets.delete(tracked));
      trackTunnelSocket(tunnelSockets, tracked, connection);

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'gRPC upstream port');
      upstreamSession = connect(`http://${upstreamHost}:${port}`);
      upstreamSession.on('error', fail);
      upstream = upstreamSession.request({
        ':method': 'POST',
        ':path': `/${tunnel.protocol}/Tun`,
        'content-type': headers['content-type'],
        te: 'trailers',
        ...Object.fromEntries(
          ['grpc-encoding', 'grpc-accept-encoding', 'grpc-timeout']
            .filter((name) => headers[name] !== undefined)
            .map((name) => [name, headers[name]]),
        ),
      });
      timer = setTimeout(
        () =>
          fail(
            Object.assign(new Error('gRPC upstream handshake timed out'), {
              code: 'ETIMEDOUT',
            }),
          ),
        5000,
      );
      timer.unref();
      let trailers = {};
      let initialStatus;
      upstream.on('response', (response) => {
        clearTimeout(timer);
        if (stream.destroyed || stream.closed) return;
        connection.diagnostics?.handshake(response[':status']);
        initialStatus = response['grpc-status'];
        stream.respond(response, { waitForTrailers: true });
      });
      upstream.on('trailers', (value) => {
        trailers = value;
      });
      stream.on('wantTrailers', () => {
        if (stream.destroyed || stream.closed) return;
        stream.sendTrailers(trailers);
        // Node queues trailer submission with setImmediate; close after it.
        setImmediate(() => {
          if (!stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_NO_ERROR);
        });
      });
      upstream.on('error', fail);
      upstream.once('close', () => {
        if (!upstream.readableEnded) {
          fail(
            Object.assign(new Error('gRPC upstream closed early'), {
              code: 'ERR_GRPC_UPSTREAM_CLOSED',
            }),
          );
        } else upstreamSession?.close();
      });
      upstream.on('end', () => {
        if (stream.destroyed || stream.closed || failed) return;
        if (trailers['grpc-status'] === undefined && initialStatus === undefined) {
          fail(Object.assign(new Error('gRPC upstream omitted status'), { code: 'ERR_GRPC_MISSING_STATUS' }));
          return;
        }
        stream.end();
        upstreamSession?.close();
      });
      stream.on('data', (chunk) => {
        uploadBytes += chunk.length;
      });
      upstream.on('data', (chunk) => {
        downloadBytes += chunk.length;
      });
      stream.pipe(upstream);
      upstream.pipe(stream, { end: false });
    } catch (error) {
      clearTimeout(timer);
      const status = error.reason ? error.status : 503;
      const details = { activeIpCount: error.activeIpCount, maxConcurrentIps: error.maxConcurrentIps };
      diagnostics.rejected(attempt, status, error.reason ?? 'authorization_or_proxy_failure', details);
      if (error.reason) logger.warn({ ...attempt, ...details }, error.message);
      else logger.error({ ...attempt, errorCode: error.code }, 'Gateway gRPC authorization or proxy failed');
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
