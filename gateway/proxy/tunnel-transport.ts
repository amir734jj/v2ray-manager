import { constants, type Http2Stream } from 'node:http2';
import lodash from 'lodash';
import type { Logger } from 'pino';
import { DateTime } from 'luxon';
import { REJECTION_REASON } from '../shared';
import { MAX_USER_AGENT_LENGTH, trackConnection, type TrafficMeter, type TrafficMeasurement } from '../services';

import { trackTunnelSocket } from './index.ts';
import type {
  DiagnosticsClient,
  TunnelDiagnostics,
  SocketRecords,
  TransportConnection,
  TransportSocket,
  TunnelClient,
  TunnelSocketsMap,
} from './index.ts';

// Node's default HTTP/2 flow-control windows are 64 KiB per stream and per connection, which caps a
// tunnel at window / RTT (≈0.65 MB/s at 100 ms RTT). Both windows must be raised; either alone has no effect.
export const HTTP2_WINDOW_BYTES = 8 * 1024 * 1024;
export const HTTP2_SESSION_MEMORY_MB = 64;

const statusLines: Record<number, string> = {
  403: '403 Forbidden',
  404: '404 Not Found',
  426: '426 Upgrade Required',
  429: '429 Too Many Requests',
  502: '502 Bad Gateway',
  503: '503 Service Unavailable',
};

export type TunnelRejectionError = {
  status?: number;
  reason?: string;
  message?: string;
  code?: string;
  activeIpCount?: number;
  maxConcurrentIps?: number;
};

export function writeTunnelRejection(
  socket: { destroyed: boolean; end(chunk: string): unknown },
  status: number,
  body = '',
) {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${statusLines[status]}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function userAgentOf(value: unknown, { trim = false }: { trim?: boolean } = {}): string {
  if (!lodash.isString(value)) return 'Unknown';
  if (trim) return value.trim().slice(0, MAX_USER_AGENT_LENGTH) || 'Unknown';
  return value.slice(0, MAX_USER_AGENT_LENGTH);
}

export function rejectionStatus(error: TunnelRejectionError): number {
  return error.reason && lodash.isNumber(error.status) ? error.status : 503;
}

export function rejectionDetails(error: TunnelRejectionError): {
  activeIpCount?: number;
  maxConcurrentIps?: number;
} {
  return { activeIpCount: error.activeIpCount, maxConcurrentIps: error.maxConcurrentIps };
}

export function recordTunnelRejection({
  error,
  attempt,
  diagnostics,
  logger,
  connection,
  logMessage,
}: {
  error: TunnelRejectionError;
  attempt: DiagnosticsClient;
  diagnostics: TunnelDiagnostics;
  logger: Logger;
  connection?: TransportConnection | null;
  logMessage: string;
}): number {
  const status = rejectionStatus(error);
  const details = rejectionDetails(error);
  diagnostics.rejected(attempt, status, error.reason ?? REJECTION_REASON.AUTHORIZATION_OR_PROXY_FAILURE, details);
  if (error.reason) logger.warn({ ...attempt, ...details }, error.message);
  else logger.error({ ...attempt, errorCode: error.code }, logMessage);
  connection?.fail();
  return status;
}

// Tracks byte counters for an HTTP/2 stream behind the socket-like shape used by trackConnection.
export function trackedHttp2Stream(stream: Http2Stream, bytes: { upload: number; download: number }): TransportSocket {
  return {
    get bytesRead() {
      return bytes.upload;
    },
    get bytesWritten() {
      return bytes.download;
    },
    get destroyed() {
      return stream.destroyed || stream.closed;
    },
    remoteAddress: stream.session?.socket?.remoteAddress,
    once: stream.once.bind(stream),
    destroy: () => stream.close(constants.NGHTTP2_CANCEL),
  };
}

export function registerTransportConnection({
  transport,
  protocol,
  attempt,
  tracked,
  sockets,
  tunnelSockets,
  diagnostics,
  traffic,
  measurements,
  successStatus = 101,
  bufferedBytes = 0,
  userAgent,
}: {
  transport: string;
  protocol: string;
  attempt: TunnelClient;
  tracked: TransportSocket;
  sockets: SocketRecords;
  tunnelSockets: TunnelSocketsMap;
  diagnostics: TunnelDiagnostics;
  traffic?: Map<string, TrafficMeter> | null;
  measurements?: WeakMap<TransportConnection, TrafficMeasurement>;
  successStatus?: number;
  bufferedBytes?: number;
  userAgent?: string;
}): TransportConnection {
  const client: TunnelClient = { ...attempt, connectedAt: DateTime.now().toUTC().toISO()! };
  if (userAgent !== undefined) client.userAgent = userAgent;
  const connection: TransportConnection = {
    client,
    blocked: false,
    fail: trackConnection(transport, protocol, tracked, { ...client, bufferedBytes }),
    diagnostics: diagnostics.track(tracked, client, bufferedBytes, successStatus),
  };
  const meter = traffic?.get(protocol);
  const measurement = meter?.track(tracked, bufferedBytes, true);
  if (measurement && measurements) measurements.set(connection, measurement);
  sockets.set(tracked, connection);
  tracked.once('close', () => sockets.delete(tracked));
  trackTunnelSocket(tunnelSockets, tracked, connection);
  return connection;
}
