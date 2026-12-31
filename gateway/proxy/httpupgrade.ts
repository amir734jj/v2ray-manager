import { createServer, request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { parsePort } from '../config';
import { clientAddress, httpUpgradeProtocolPorts, MAX_USER_AGENT_LENGTH, trackConnection } from '../services';
import { parseTunnelPath } from './paths.ts';
import { checkTunnelIp, trackTunnelSocket } from './sockets.ts';

const statusLines = {
  403: '403 Forbidden',
  404: '404 Not Found',
  426: '426 Upgrade Required',
  429: '429 Too Many Requests',
  502: '502 Bad Gateway',
  503: '503 Service Unavailable',
};

function reject(socket, status, body = '') {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${statusLines[status]}\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
}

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
}) {
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (request.method === 'GET' && path === '/healthz') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
      return;
    }
    response.writeHead(parseTunnelPath(path) ? 426 : 404, { connection: 'close' }).end();
  });
  const active = new Set();

  server.on('upgrade', (request, socket, head) => {
    const attempt = { connectionId: randomUUID(), transport: 'httpupgrade' };
    let connection;
    let upstream;
    let timer;
    let failed = false;

    function fail(error) {
      if (failed || connection?.blocked) return;
      failed = true;
      clearTimeout(timer);
      connection?.fail();
      connection?.diagnostics?.proxyError(error);
      logger.error({ ...attempt, errorCode: error.code }, 'Gateway HTTPUpgrade upstream failed');
      reject(socket, 502, 'Bad Gateway\n');
      socket.destroy();
      upstream?.destroy();
    }

    socket.on('error', (error) => {
      if (connection?.blocked) return;
      connection?.fail();
      logger.warn({ ...attempt, errorCode: error.code }, 'Gateway HTTPUpgrade client socket error');
    });
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      const parsed = parseTunnelPath(path);
      if (!parsed || request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
        diagnostics.rejected(attempt, 404, 'unknown_httpupgrade_tunnel');
        reject(socket, 404);
        return;
      }
      attempt.protocol = parsed.protocol;
      const tunnel = tunnels.authorize(path, 'httpupgrade');
      if (socket.destroyed) return;
      if (!tunnel) {
        diagnostics.rejected(attempt, 403, 'credential_unavailable');
        reject(socket, 403);
        return;
      }
      const metadata = clientAddress(request, { trustProxy, trustCloudflareHeaders, logger });
      Object.assign(attempt, metadata, { tunnelId: tunnel.id, subscriptionName: tunnel.name });
      checkTunnelIp(tunnel, metadata, tunnelSockets, blocklist);
      const userAgent = request.headers['user-agent'];
      const client = {
        ...attempt,
        connectedAt: new Date().toISOString(),
        userAgent:
          typeof userAgent === 'string' ? userAgent.trim().slice(0, MAX_USER_AGENT_LENGTH) || 'Unknown' : 'Unknown',
      };
      connection = {
        client,
        blocked: false,
        fail: trackConnection('httpupgrade', tunnel.protocol, socket, { ...client, bufferedBytes: head.length }),
        diagnostics: diagnostics.track(socket, client, head.length),
      };
      sockets.set(socket, connection);
      active.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
        active.delete(socket);
        clearTimeout(timer);
        upstream?.destroy();
      });
      trackTunnelSocket(tunnelSockets, socket, connection);

      const port = parsePort(tunnel.upstreamPort ?? upstreamPorts[tunnel.protocol], 'HTTPUpgrade upstream port');
      const upstreamRequest = httpRequest({
        host: upstreamHost,
        port,
        method: 'GET',
        path: `/${tunnel.protocol}`,
        headers: { host: request.headers.host ?? upstreamHost, connection: 'Upgrade', upgrade: 'websocket' },
      });
      connection.diagnostics?.request(upstreamRequest);
      const meter = traffic?.get(tunnel.protocol);
      upstreamRequest.once('socket', (upstreamSocket) => {
        upstream = upstreamSocket;
        if (meter) measurements.set(connection, meter.track(upstreamSocket, 0, true));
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
        const headers = [];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          headers.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`);
        }
        socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${headers.join('')}\r\n`);
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head.length) upstreamSocket.write(head);
        upstreamSocket.on('error', (error) => {
          connection.diagnostics?.proxyError(error);
          socket.destroy();
        });
        upstreamSocket.once('close', () => socket.destroy());
        socket.pipe(upstreamSocket);
        upstreamSocket.pipe(socket);
      });
      upstreamRequest.end();
    } catch (error) {
      clearTimeout(timer);
      const status = error.reason ? error.status : 503;
      const details = { activeIpCount: error.activeIpCount, maxConcurrentIps: error.maxConcurrentIps };
      diagnostics.rejected(attempt, status, error.reason ?? 'authorization_or_proxy_failure', details);
      if (error.reason) logger.warn({ ...attempt, ...details }, error.message);
      else logger.error({ ...attempt, errorCode: error.code }, 'Gateway HTTPUpgrade authorization or proxy failed');
      connection?.fail();
      reject(socket, status, error.reason === 'ip_blocked' ? 'Blocked\n' : '');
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
