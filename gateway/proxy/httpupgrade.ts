import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import lodash from 'lodash';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { parsePort } from '../config';
import { clientAddress, httpUpgradeProtocolPorts, errorCode } from '../services';

import { REJECTION_REASON, TRANSPORT } from '../shared';
import { parseTunnelPath, checkTunnelIp } from './index.ts';

import {
  recordTunnelRejection,
  registerTransportConnection,
  userAgentOf,
  writeTunnelRejection as reject,
  type TunnelRejectionError,
  TransportConnection,
  TransportGatewayOptions,
  TunnelAttempt,
  TunnelClient,
} from './index.ts';

export function createHttpUpgradeGateway({
  upstreamHost,
  upstreamPorts = httpUpgradeProtocolPorts,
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
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (request.method === 'GET' && path === '/healthz') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
      return;
    }
    response.writeHead(parseTunnelPath(path) ? 426 : 404, { connection: 'close' }).end();
  });
  const active = new Set<Duplex>();

  server.on('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const attempt: TunnelAttempt = { connectionId: randomUUID(), transport: TRANSPORT.HTTPUPGRADE };
    let connection: TransportConnection | undefined;
    let upstream: { destroy(): unknown } | undefined;
    let timer: NodeJS.Timeout | undefined;
    let failed = false;

    function fail(error: unknown) {
      if (failed || connection?.blocked) return;
      failed = true;
      clearTimeout(timer);
      connection?.fail();
      connection?.diagnostics?.proxyError(error);
      logger.error({ ...attempt, errorCode: errorCode(error) }, 'Gateway HTTPUpgrade upstream failed');
      reject(socket, 502, 'Bad Gateway\n');
      socket.destroy();
      upstream?.destroy();
    }

    socket.on('error', (error) => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: errorCode(error) }, 'Gateway HTTPUpgrade client socket error');
    });
    try {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const parsed = parseTunnelPath(path);
      if (!parsed || request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
        diagnostics.rejected(attempt, 404, REJECTION_REASON.UNKNOWN_HTTPUPGRADE_TUNNEL);
        reject(socket, 404);
        return;
      }
      attempt.protocol = parsed.protocol;
      const tunnel = tunnels.authorize(path, TRANSPORT.HTTPUPGRADE);
      if (socket.destroyed) return;
      if (!tunnel) {
        diagnostics.rejected(attempt, 403, REJECTION_REASON.CREDENTIAL_UNAVAILABLE);
        reject(socket, 403);
        return;
      }
      const metadata = clientAddress(request, { trustProxy, trustCloudflareHeaders, logger });
      Object.assign(attempt, metadata, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);
      const activeConnection = registerTransportConnection({
        transport: TRANSPORT.HTTPUPGRADE,
        protocol: tunnel.protocol,
        attempt: attempt as TunnelClient,
        tracked: socket,
        sockets,
        tunnelSockets,
        diagnostics,
        traffic,
        measurements,
        bufferedBytes: head.length,
        userAgent: userAgentOf(request.headers['user-agent'], { trim: true }),
      });
      connection = activeConnection;
      active.add(socket);
      socket.once('close', () => {
        active.delete(socket);
        clearTimeout(timer);
        upstream?.destroy();
      });

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'HTTPUpgrade upstream port');
      const upstreamRequest = httpRequest({
        host: upstreamHost,
        port,
        method: 'GET',
        path: `/${tunnel.protocol}`,
        headers: { host: request.headers.host ?? upstreamHost, connection: 'Upgrade', upgrade: 'websocket' },
      });
      activeConnection.diagnostics?.request(upstreamRequest);
      const meter = traffic?.get(tunnel.protocol);
      upstreamRequest.once('socket', (upstreamSocket) => {
        upstream = upstreamSocket;
        const measurement = meter?.track(upstreamSocket, 0, true);
        if (meter && measurement && measurements) measurements.set(activeConnection, measurement);
      });
      timer = setTimeout(
        () =>
          fail(
            Object.assign(new Error('HTTPUpgrade upstream handshake timed out'), {
              code: 'ETIMEDOUT',
            }),
          ),
        5000,
      );
      timer.unref();
      upstreamRequest.on('error', fail);
      upstreamRequest.on('response', (response) => {
        response.resume();
        fail(
          Object.assign(new Error(`HTTPUpgrade upstream returned ${response.statusCode}`), {
            code: 'ERR_HTTPUPGRADE_REJECTED',
          }),
        );
      });
      upstreamRequest.on('upgrade', (response, upstreamSocket, upstreamHead) => {
        clearTimeout(timer);
        upstream = upstreamSocket;
        if (socket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        const headers: string[] = [];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          headers.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`);
        }
        socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${lodash.join(headers, '')}\r\n`);
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head.length) upstreamSocket.write(head);
        upstreamSocket.on('error', (error) => {
          activeConnection.diagnostics?.proxyError(error);
          socket.destroy();
        });
        upstreamSocket.once('close', () => socket.destroy());
        socket.pipe(upstreamSocket);
        upstreamSocket.pipe(socket);
      });
      upstreamRequest.end();
    } catch (error) {
      clearTimeout(timer);
      const failure = error as TunnelRejectionError;
      const status = recordTunnelRejection({
        error: failure,
        attempt,
        diagnostics,
        logger,
        connection,
        logMessage: 'Gateway HTTPUpgrade authorization or proxy failed',
      });
      reject(socket, status, failure.reason === REJECTION_REASON.IP_BLOCKED ? 'Blocked\n' : '');
      upstream?.destroy();
    }
  });

  return {
    server,
    stop() {
      for (const socket of active) socket.destroy();
    },
  };
}
