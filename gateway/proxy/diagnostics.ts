import type { Logger } from 'pino';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import {
  DIAGNOSTICS_EVENT_TYPE,
  DIAGNOSTICS_SEVERITY,
  DIAGNOSTICS_SIDE,
  type DiagnosticsEventType,
  type DiagnosticsSeverity,
  type DiagnosticsSide,
} from '../shared';

export type DiagnosticsSocket = {
  readonly bytesRead: number;
  readonly bytesWritten: number;
  readonly remoteAddress?: string;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
};

export type DiagnosticsUpstreamSocket = {
  readonly bytesRead: number;
  readonly bytesWritten: number;
  readonly remoteAddress?: string;
  readonly remotePort?: number;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
};

export type DiagnosticsRequest = {
  once(event: string, listener: (...args: unknown[]) => void): unknown;
};

export type DiagnosticsError = { code?: string; syscall?: string };

export type DiagnosticsClient = {
  connectionId?: string | null;
  tunnelId?: string | null;
  subscriptionName?: string | null;
  ip?: string | null;
  protocol?: string | null;
  [key: string]: unknown;
};

export type DiagnosticsFields = DiagnosticsClient & {
  observedAt?: string | null;
  closedAt?: string | null;
  statusCode?: number | null;
  handshakeStatus?: number | null;
  handshakeMs?: number | null;
  durationMs?: number | null;
  firstObservedClose?: { side: DiagnosticsSide; event: string } | null;
  gatewayReason?: string | null;
  reason?: string | null;
  socketError?: { side: DiagnosticsSide; code: string; syscall: string | null } | null;
  hadError?: boolean;
  socketPeerIp?: string | null;
  upstreamAddress?: string | null;
  upstreamPort?: number | null;
  uploadBytes?: number | null;
  downloadBytes?: number | null;
  upstreamUploadBytes?: number | null;
  upstreamDownloadBytes?: number | null;
  activeIpCount?: number | null;
  maxConcurrentIps?: number | null;
};

export type DiagnosticsEvent = {
  type: DiagnosticsEventType;
  severity: DiagnosticsSeverity;
  observedAt?: string | null;
  connectionId: string | null;
  tunnelId: string | null;
  subscriptionName: string | null;
  ip: string | null;
  protocol: string | null;
  statusCode: number | null;
  durationMs: number | null;
  handshakeMs: number | null;
  firstObservedClose: { side: DiagnosticsSide; event: string } | null;
  gatewayReason: string | null;
  socketError: { side: DiagnosticsSide; code: string; syscall: string | null } | null;
  hadError: boolean;
  socketPeerIp: string | null;
  upstreamAddress: string | null;
  upstreamPort: number | null;
  uploadBytes: number | null;
  downloadBytes: number | null;
  upstreamUploadBytes: number | null;
  upstreamDownloadBytes: number | null;
  activeIpCount: number | null;
  maxConcurrentIps: number | null;
};

export type TunnelDiagnostics = {
  enabled: boolean;
  snapshot: () => {
    enabled: boolean;
    eventLimit: number;
    recentEvents: DiagnosticsEvent[];
    lastEventLoopDelay: { observedAt: string; lagMs: number } | null;
  };
  rejected: (
    client: DiagnosticsClient,
    statusCode: number,
    reason: string,
    details?: DiagnosticsRejectionDetails,
  ) => void;
  track: (
    socket: DiagnosticsSocket,
    client: DiagnosticsClient,
    bufferedBytes?: number,
    successStatus?: number,
  ) => TrackedConnectionDiagnostics | null;
  watchEventLoop: () => () => void;
};

export type DiagnosticsRejectionDetails = {
  activeIpCount?: number;
  maxConcurrentIps?: number;
  errorCode?: string | null;
};

export type TrackedConnectionDiagnostics = {
  handshake: (statusCode: number) => void;
  request: (request: DiagnosticsRequest) => void;
  gatewayClose: (reason: string) => void;
  proxyError: (error: unknown) => void;
};

type DiagnosticsOptions = {
  enabled?: boolean;
  logger: Logger;
  now?: () => number;
  onChange?: () => void;
};

export function createTunnelDiagnostics({
  enabled = false,
  logger,
  now = () => performance.now(),
  onChange = () => {},
}: DiagnosticsOptions): TunnelDiagnostics {
  const recentEvents: DiagnosticsEvent[] = [];
  let lastEventLoopDelay: { observedAt: string; lagMs: number } | null = null;

  function record(type: DiagnosticsEventType, fields: DiagnosticsFields, severity: DiagnosticsSeverity) {
    recentEvents.unshift({
      type,
      severity,
      observedAt: fields.closedAt ?? fields.observedAt,
      connectionId: fields.connectionId ?? null,
      tunnelId: fields.tunnelId ?? null,
      subscriptionName: fields.subscriptionName ?? null,
      ip: fields.ip ?? null,
      protocol: fields.protocol ?? null,
      statusCode: fields.handshakeStatus ?? fields.statusCode ?? null,
      durationMs: fields.durationMs ?? null,
      handshakeMs: fields.handshakeMs ?? null,
      firstObservedClose: fields.firstObservedClose ? { ...fields.firstObservedClose } : null,
      gatewayReason: fields.gatewayReason ?? fields.reason ?? null,
      socketError: fields.socketError ? { ...fields.socketError } : null,
      hadError: Boolean(fields.hadError),
      socketPeerIp: fields.socketPeerIp ?? null,
      upstreamAddress: fields.upstreamAddress ?? null,
      upstreamPort: fields.upstreamPort ?? null,
      uploadBytes: fields.uploadBytes ?? null,
      downloadBytes: fields.downloadBytes ?? null,
      upstreamUploadBytes: fields.upstreamUploadBytes ?? null,
      upstreamDownloadBytes: fields.upstreamDownloadBytes ?? null,
      activeIpCount: fields.activeIpCount ?? null,
      maxConcurrentIps: fields.maxConcurrentIps ?? null,
    });
    if (recentEvents.length > 50) recentEvents.pop();
    onChange();
  }

  return {
    enabled,
    snapshot: () => ({
      enabled,
      eventLimit: 50,
      recentEvents: lodash.clone(recentEvents),
      lastEventLoopDelay: lastEventLoopDelay ? { ...lastEventLoopDelay } : null,
    }),
    rejected(client: DiagnosticsClient, statusCode: number, reason: string, details: DiagnosticsRejectionDetails = {}) {
      if (!enabled) return;
      const fields: DiagnosticsFields = {
        ...client,
        observedAt: DateTime.now().toUTC().toISO()!,
        statusCode,
        reason,
        ...details,
      };
      logger.warn(fields, 'Tunnel handshake rejected');
      record(DIAGNOSTICS_EVENT_TYPE.REJECTED, fields, DIAGNOSTICS_SEVERITY.WARNING);
    },
    track(
      socket: DiagnosticsSocket,
      client: DiagnosticsClient,
      bufferedBytes = 0,
      successStatus = 101,
    ): TrackedConnectionDiagnostics | null {
      if (!enabled) return null;
      const startedAt = now();
      const baseline = { upload: socket.bytesRead - bufferedBytes, download: socket.bytesWritten };
      const socketPeerIp = socket.remoteAddress ?? null;
      let firstObservedClose: { side: DiagnosticsSide; event: string } | null = null;
      let gatewayReason: string | null = null;
      let socketError: { side: DiagnosticsSide; code: string; syscall: string | null } | null = null;
      let handshakeStatus: number | null = null;
      let handshakeMs: number | null = null;
      let upstream: DiagnosticsUpstreamSocket | null = null;
      let upstreamBaseline = { upload: 0, download: 0 };
      let upstreamAddress: string | null = null;
      let upstreamPort: number | null = null;
      let closed = false;

      function captureUpstreamEndpoint(targetSocket?: DiagnosticsUpstreamSocket | null) {
        upstreamAddress = targetSocket?.remoteAddress ?? upstreamAddress;
        upstreamPort = targetSocket?.remotePort ?? upstreamPort;
      }

      function observe(side: DiagnosticsSide, event: string, error?: unknown) {
        firstObservedClose ??= { side, event };
        if (error) {
          const details = error as DiagnosticsError;
          socketError ??= { side, code: details.code ?? 'UNKNOWN', syscall: details.syscall ?? null };
        }
      }

      function handshake(statusCode: number) {
        if (closed || handshakeStatus !== null) return;
        captureUpstreamEndpoint(upstream);
        handshakeStatus = statusCode;
        handshakeMs = Math.max(0, now() - startedAt);
        logger.debug(
          {
            ...client,
            observedAt: DateTime.now().toUTC().toISO()!,
            statusCode,
            handshakeMs,
          },
          'Tunnel handshake completed',
        );
      }

      socket.once('end', () => observe(DIAGNOSTICS_SIDE.CLIENT_FACING, 'end'));
      socket.once('error', (error) => observe(DIAGNOSTICS_SIDE.CLIENT_FACING, 'error', error));
      socket.once('close', (hadError) => {
        observe(DIAGNOSTICS_SIDE.CLIENT_FACING, 'close');
        closed = true;
        const fields: DiagnosticsFields = {
          ...client,
          closedAt: DateTime.now().toUTC().toISO()!,
          durationMs: Math.max(0, now() - startedAt),
          handshakeStatus,
          handshakeMs,
          firstObservedClose,
          gatewayReason,
          socketError,
          hadError: Boolean(hadError),
          socketPeerIp,
          upstreamAddress,
          upstreamPort,
          uploadBytes: socket.bytesRead - baseline.upload,
          downloadBytes: socket.bytesWritten - baseline.download,
          upstreamUploadBytes: upstream ? upstream.bytesWritten - upstreamBaseline.upload : null,
          upstreamDownloadBytes: upstream ? upstream.bytesRead - upstreamBaseline.download : null,
        };
        if (socketError || hadError || (handshakeStatus !== null && handshakeStatus !== successStatus)) {
          logger.warn(fields, 'Tunnel socket closed');
          record(DIAGNOSTICS_EVENT_TYPE.CLOSED, fields, DIAGNOSTICS_SEVERITY.WARNING);
        } else {
          logger.debug(fields, 'Tunnel socket closed');
          record(DIAGNOSTICS_EVENT_TYPE.CLOSED, fields, DIAGNOSTICS_SEVERITY.INFO);
        }
      });

      return {
        handshake,
        request(request: DiagnosticsRequest) {
          request.once('socket', (targetSocket) => {
            const socketRef = targetSocket as DiagnosticsUpstreamSocket;
            upstream = socketRef;
            upstreamBaseline = { upload: socketRef.bytesWritten, download: socketRef.bytesRead };
            captureUpstreamEndpoint(socketRef);
            socketRef.once('connect', () => captureUpstreamEndpoint(socketRef));
            socketRef.once('end', () => observe(DIAGNOSTICS_SIDE.UPSTREAM, 'end'));
            socketRef.once('error', (error) => observe(DIAGNOSTICS_SIDE.UPSTREAM, 'error', error));
            socketRef.once('close', () => observe(DIAGNOSTICS_SIDE.UPSTREAM, 'close'));
          });
          request.once('upgrade', (response, targetSocket) => {
            captureUpstreamEndpoint(targetSocket as DiagnosticsUpstreamSocket);
            handshake((response as { statusCode: number }).statusCode);
          });
          request.once('response', (response) => handshake((response as { statusCode: number }).statusCode));
          request.once('error', (error) => observe(DIAGNOSTICS_SIDE.UPSTREAM, 'error', error));
        },
        gatewayClose(reason: string) {
          gatewayReason = reason;
          observe(DIAGNOSTICS_SIDE.GATEWAY, 'destroy');
        },
        proxyError(error: unknown) {
          observe(DIAGNOSTICS_SIDE.UPSTREAM, 'error', error);
        },
      };
    },
    watchEventLoop() {
      if (!enabled) return () => {};
      let previousAt = now();
      const timer = setInterval(() => {
        const currentAt = now();
        const lagMs = Math.max(0, currentAt - previousAt - 1000);
        previousAt = currentAt;
        if (lagMs >= 250) {
          lastEventLoopDelay = { observedAt: DateTime.now().toUTC().toISO()!, lagMs };
          logger.warn(lastEventLoopDelay, 'Gateway event loop delayed');
          onChange();
        }
      }, 1000);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
