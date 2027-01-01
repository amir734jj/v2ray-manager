import { randomInt, randomUUID } from 'node:crypto';
import {
  constants,
  createServer,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2';
import { createConnection, type Socket } from 'node:net';
import lodash from 'lodash';
import { parsePort } from '../config';
import { clientAddress, xhttpProtocolPorts, errorCode } from '../services';

import { REJECTION_REASON, TRANSPORT } from '../shared';
import { parseTunnelPath, checkTunnelIp, createXhttpSessions } from './index.ts';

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

const sessionIdPattern = new RegExp(`^${UUID_SOURCE}$`);
const sequencePattern = /^(0|[1-9]\d*)$/;

function respond(stream: ServerHttp2Stream, download: boolean, endStream = false) {
  stream.respond(
    {
      ':status': 200,
      ...(download && { 'content-type': 'text/event-stream' }),
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      'x-padding': 'X'.repeat(randomInt(100, 1001)),
    },
    { endStream },
  );
}

function reject(stream: ServerHttp2Stream, status: number) {
  if (stream.closed || stream.destroyed) return;
  if (stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  else {
    stream.respond({ ':status': status }, { endStream: true });
    stream.resume();
  }
}

export function createXhttpGateway({
  upstreamHost,
  upstreamPorts = xhttpProtocolPorts,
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
  const split = createXhttpSessions(respond);
  server.on('session', (session) => {
    session.setLocalWindowSize(HTTP2_WINDOW_BYTES);
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
    session.on('error', (error) => logger.warn({ errorCode: errorCode(error) }, 'Gateway XHTTP session error'));
  });
  server.on('sessionError', (error) => logger.warn({ errorCode: errorCode(error) }, 'Gateway XHTTP session rejected'));
  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    const attempt: TunnelAttempt = { connectionId: randomUUID(), transport: TRANSPORT.XHTTP };
    let upstream: Socket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let connection: TransportConnection | undefined;
    const bytes = { upload: 0, download: 0 };
    stream.on('error', (error) => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: errorCode(error) }, 'Gateway XHTTP client stream error');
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
      const [, protocol, credential, sessionId, sequenceText, ...extra] = path.split('/');
      const method = headers[':method'];
      const tunnelPath = sessionId ? `/${protocol}/${credential}` : path;
      const parsed = parseTunnelPath(tunnelPath);
      const sequence = sequenceText === undefined ? null : Number(sequenceText);
      const validSplit =
        path.startsWith('/') &&
        sessionId &&
        sessionIdPattern.test(sessionId) &&
        extra.length === 0 &&
        (sequence === null || (sequencePattern.test(sequenceText) && lodash.isSafeInteger(sequence))) &&
        (method === 'POST' || (method === 'GET' && sequence === null));
      if (!parsed || (sessionId ? !validSplit : method !== 'POST')) {
        diagnostics.rejected(attempt, 404, REJECTION_REASON.UNKNOWN_XHTTP_TUNNEL);
        reject(stream, 404);
        return;
      }
      attempt.protocol = parsed.protocol;
      const tunnel = tunnels.authorize(tunnelPath, TRANSPORT.XHTTP);
      if (!tunnel) {
        diagnostics.rejected(attempt, 403, REJECTION_REASON.CREDENTIAL_UNAVAILABLE);
        reject(stream, 403);
        return;
      }
      const socket = { remoteAddress: stream.session?.socket?.remoteAddress };
      const metadata = clientAddress({ headers, socket }, { trustProxy, trustCloudflareHeaders, logger });
      Object.assign(attempt, metadata, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);

      const key = sessionId && `${tunnelPath}/${sessionId}`;
      const input = key
        ? split.open({
            key,
            ip: metadata.ip,
            stream,
            method,
            sequence,
            reject(status, reason) {
              diagnostics.rejected(attempt, status, reason);
              reject(stream, status);
            },
          })
        : stream;
      if (!input) return;

      const tracked = trackedHttp2Stream(stream, bytes);
      const active = registerTransportConnection({
        transport: TRANSPORT.XHTTP,
        protocol: tunnel.protocol,
        attempt: attempt as TunnelClient,
        tracked,
        sockets,
        tunnelSockets,
        diagnostics,
        traffic,
        measurements,
        successStatus: 200,
        userAgent: userAgentOf(headers['user-agent']),
      });
      connection = active;

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'XHTTP upstream port');
      const upstreamSocket = createConnection({ host: upstreamHost, port, allowHalfOpen: true });
      upstream = upstreamSocket;
      upstreamSocket.on('error', (error) => {
        if (tracked.destroyed || active.blocked) return;
        active.fail();
        active.diagnostics?.proxyError(error);
        logger.error({ ...attempt, errorCode: errorCode(error) }, 'Gateway XHTTP upstream failed');
        reject(stream, 502);
      });
      timer = setTimeout(
        () =>
          upstreamSocket.destroy(
            Object.assign(new Error('XHTTP upstream connect timed out'), {
              code: 'ETIMEDOUT',
            }),
          ),
        5000,
      );
      timer.unref();
      upstreamSocket.once('connect', () => {
        clearTimeout(timer);
        if (tracked.destroyed) return;
        active.diagnostics?.handshake(200);
        respond(stream, true);
        input.on('data', (chunk: Buffer) => {
          bytes.upload += chunk.length;
        });
        upstreamSocket.on('data', (chunk) => {
          bytes.download += chunk.length;
        });
        input.pipe(upstreamSocket);
        upstreamSocket.pipe(stream);
        if (key) split.start(key);
      });
    } catch (error) {
      const status = recordTunnelRejection({
        error: error as TunnelRejectionError,
        attempt,
        diagnostics,
        logger,
        connection,
        logMessage: 'Gateway XHTTP authorization or proxy failed',
      });
      reject(stream, status);
      upstream?.destroy();
    }
  });
  return {
    server,
    stats() {
      const splitStats = split.stats();
      return {
        http2Sessions: sessions.size,
        sessions: splitStats.sessions,
        packets: splitStats.packets,
        bufferedBytes: splitStats.bufferedBytes,
      };
    },
    stop() {
      split.stop();
      for (const session of sessions) session.destroy();
    },
  };
}
