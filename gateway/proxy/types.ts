import type { Logger } from 'pino';
import type { ConnectionService } from '../shared';
import type { TrustProxy, TrafficMeter, TrafficMeasurement } from '../services';

import type { TrackedConnectionDiagnostics, TunnelDiagnostics } from './index.ts';

export type TunnelAuthorizer = Pick<ConnectionService, 'authorize'>;

export type BlocklistLookup = { has: (ip: string) => boolean };

export type TransportGatewayOptions = {
  upstreamHost: string;
  upstreamPorts?: Record<string, number>;
  tunnels: TunnelAuthorizer;
  sockets: SocketRecords;
  tunnelSockets: TunnelSocketsMap;
  blocklist: BlocklistLookup;
  logger: Logger;
  diagnostics: TunnelDiagnostics;
  trustProxy?: TrustProxy;
  trustCloudflareHeaders?: boolean | 'auto';
  traffic?: Map<string, TrafficMeter> | null;
  measurements?: WeakMap<TransportConnection, TrafficMeasurement>;
};

export type TransportSocket = {
  readonly bytesRead: number;
  readonly bytesWritten: number;
  readonly destroyed: boolean;
  readonly remoteAddress?: string;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  destroy(): unknown;
};

export type TunnelClient = {
  connectionId: string;
  tunnelId?: string;
  subscriptionName?: string;
  protocol?: string;
  transport?: string;
  ip?: string | null;
  country?: string;
  userAgent?: string;
  connectedAt?: string;
};

export type TunnelAttempt = Omit<TunnelClient, 'connectionId'> & {
  connectionId?: string | null;
  [key: string]: unknown;
};

export type TransportConnection = {
  client: TunnelClient;
  blocked: boolean;
  fail: () => void;
  diagnostics: TrackedConnectionDiagnostics | null;
};

export type TunnelSocketsMap = Map<string, Map<TransportSocket, TransportConnection>>;
export type SocketRecords = Map<TransportSocket, TransportConnection | null>;
export type TrafficMeters = Map<string, TrafficMeasurement>;
