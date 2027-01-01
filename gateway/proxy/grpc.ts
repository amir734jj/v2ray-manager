import {
  connect,
  createServer,
  constants,
  type ClientHttp2Session,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2';
import { randomUUID } from 'node:crypto';
import lodash from 'lodash';
import { parsePort } from '../config';
import { clientAddress, grpcProtocolPorts, protocols, errorCode } from '../services';

import { REJECTION_REASON, TRANSPORT } from '../shared';
import { checkTunnelIp } from './index.ts';
import { UUID_SOURCE } from '../schema';
import {
  recordTunnelRejection,
  registerTransportConnection,
  trackedHttp2Stream,
  userAgentOf,
  type TunnelRejectionError,
  TransportConnection,
  TransportGatewayOptions,
  TunnelAttempt,
  TunnelClient,
  HTTP2_WINDOW_BYTES,
  HTTP2_SESSION_MEMORY_MB,
} from './index.ts';

const tunnelPath = new RegExp(`^/([a-z]+)-(${UUID_SOURCE})/Tun$`);

function grpcStatus(status: number) {
  if (status === 403) return '7';
  if (status === 429) return '8';
  if (status === 404) return '12';
  return '14';
}

function reject(stream: ServerHttp2Stream, status: number) {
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
}: TransportGatewayOptions) {
  const server = createServer({
    settings: { initialWindowSize: HTTP2_WINDOW_BYTES },
    maxSessionMemory: HTTP2_SESSION_MEMORY_MB,
  });
  const sessions = new Set<ServerHttp2Session>();
  server.on('session', (session) => {
    session.setLocalWindowSize(HTTP2_WINDOW_BYTES);
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
    session.on('error', (error) => logger.warn({ errorCode: errorCode(error) }, 'Gateway gRPC session error'));
  });
  server.on('sessionError', (error) => logger.warn({ errorCode: errorCode(error) }, 'Gateway gRPC session rejected'));
  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    let connection: TransportConnection | undefined;
    let upstreamSession: ClientHttp2Session | undefined;
    let timer: NodeJS.Timeout | undefined;
    const bytes = { upload: 0, download: 0 };
    let failed = false;
    const attempt: TunnelAttempt = { connectionId: randomUUID(), transport: TRANSPORT.GRPC };

    function fail(error: unknown) {
      if (failed || stream.destroyed || stream.closed || connection?.blocked) return;
      failed = true;
      clearTimeout(timer);
      connection?.fail();
      connection?.diagnostics?.proxyError(error);
      logger.error({ ...attempt, errorCode: errorCode(error) }, 'Gateway gRPC upstream failed');
      reject(stream, 503);
      upstreamSession?.destroy();
    }

    stream.on('error', (error) => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: errorCode(error) }, 'Gateway gRPC client stream error');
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
      const match = tunnelPath.exec(headers[':path'] ?? '');
      if (
        !match ||
        !lodash.includes(protocols, match[1]) ||
        headers[':method'] !== 'POST' ||
        !/^application\/grpc(?:\+[^;]+)?(?:;|$)/.test(headers['content-type'] ?? '')
      ) {
        diagnostics.rejected(attempt, 404, REJECTION_REASON.UNKNOWN_GRPC_TUNNEL);
        reject(stream, 404);
        return;
      }
      const [, protocol, tunnelId] = match;
      attempt.protocol = protocol;
      const tunnel = tunnels.authorize(`/${protocol}/${tunnelId}`, TRANSPORT.GRPC);
      if (!tunnel) {
        diagnostics.rejected(attempt, 403, REJECTION_REASON.CREDENTIAL_UNAVAILABLE);
        reject(stream, 403);
        return;
      }
      const socket = { remoteAddress: stream.session?.socket?.remoteAddress };
      const metadata = clientAddress({ headers, socket }, { trustProxy, trustCloudflareHeaders, logger });
      Object.assign(attempt, metadata, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);
      const active = registerTransportConnection({
        transport: TRANSPORT.GRPC,
        protocol: tunnel.protocol,
        attempt: attempt as TunnelClient,
        tracked: trackedHttp2Stream(stream, bytes),
        sockets,
        tunnelSockets,
        diagnostics,
        traffic,
        measurements,
        successStatus: 200,
        userAgent: userAgentOf(headers['user-agent']),
      });
      connection = active;

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'gRPC upstream port');
      const session = connect(`http://${upstreamHost}:${port}`, {
        settings: { initialWindowSize: HTTP2_WINDOW_BYTES },
        maxSessionMemory: HTTP2_SESSION_MEMORY_MB,
      });
      upstreamSession = session;
      session.once('connect', () => {
        if (!session.destroyed) session.setLocalWindowSize(HTTP2_WINDOW_BYTES);
      });
      session.on('error', fail);
      const upstreamStream = upstreamSession.request({
        ':method': 'POST',
        ':path': `/${tunnel.protocol}/Tun`,
        'content-type': headers['content-type'],
        te: 'trailers',
        ...Object.fromEntries(
          lodash.map(
            lodash.filter(
              ['grpc-encoding', 'grpc-accept-encoding', 'grpc-timeout'],
              (name) => headers[name] !== undefined,
            ),
            (name) => [name, headers[name]],
          ),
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
      let trailers: IncomingHttpHeaders = {};
      let initialStatus: string | string[] | undefined;
      upstreamStream.on('response', (response) => {
        clearTimeout(timer);
        if (stream.destroyed || stream.closed) return;
        active.diagnostics?.handshake(response[':status'] ?? 0);
        initialStatus = response['grpc-status'];
        stream.respond(response, { waitForTrailers: true });
      });
      upstreamStream.on('trailers', (value) => {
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
      upstreamStream.on('error', fail);
      upstreamStream.once('close', () => {
        if (!upstreamStream.readableEnded) {
          fail(
            Object.assign(new Error('gRPC upstream closed early'), {
              code: 'ERR_GRPC_UPSTREAM_CLOSED',
            }),
          );
        } else upstreamSession?.close();
      });
      upstreamStream.on('end', () => {
        if (stream.destroyed || stream.closed || failed) return;
        if (trailers['grpc-status'] === undefined && initialStatus === undefined) {
          fail(Object.assign(new Error('gRPC upstream omitted status'), { code: 'ERR_GRPC_MISSING_STATUS' }));
          return;
        }
        stream.end();
        upstreamSession?.close();
      });
      stream.on('data', (chunk) => {
        bytes.upload += chunk.length;
      });
      upstreamStream.on('data', (chunk) => {
        bytes.download += chunk.length;
      });
      stream.pipe(upstreamStream);
      upstreamStream.pipe(stream, { end: false });
    } catch (error) {
      clearTimeout(timer);
      const status = recordTunnelRejection({
        error: error as TunnelRejectionError,
        attempt,
        diagnostics,
        logger,
        connection,
        logMessage: 'Gateway gRPC authorization or proxy failed',
      });
      reject(stream, status);
      upstreamSession?.destroy();
    }
  });
  return {
    server,
    stats() {
      return { sessions: sessions.size };
    },
    stop() {
      for (const session of sessions) session.destroy();
    },
  };
}
