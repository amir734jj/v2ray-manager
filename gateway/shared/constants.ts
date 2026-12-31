export const PROTOCOL = Object.freeze({
  VLESS: 'vless',
  VMESS: 'vmess',
  TROJAN: 'trojan',
  SHADOWSOCKS: 'shadowsocks',
} as const);
export type Protocol = (typeof PROTOCOL)[keyof typeof PROTOCOL];
export const PROTOCOLS: readonly Protocol[] = Object.freeze(Object.values(PROTOCOL));

export const TRANSPORT = Object.freeze({
  WS: 'ws',
  GRPC: 'grpc',
  HTTPUPGRADE: 'httpupgrade',
  XHTTP: 'xhttp',
} as const);
export type Transport = (typeof TRANSPORT)[keyof typeof TRANSPORT];
export const EXTRA_TRANSPORTS = Object.freeze([TRANSPORT.HTTPUPGRADE, TRANSPORT.XHTTP] as const);
export type ExtraTransport = (typeof EXTRA_TRANSPORTS)[number];

export const XHTTP_MODE = Object.freeze({
  STREAM_ONE: 'stream-one',
  STREAM_UP: 'stream-up',
  PACKET_UP: 'packet-up',
} as const);
export type XhttpMode = (typeof XHTTP_MODE)[keyof typeof XHTTP_MODE];
export const XHTTP_MODES: readonly XhttpMode[] = Object.freeze(Object.values(XHTTP_MODE));

export const ALPN = Object.freeze({
  H2: 'h2',
  H3: 'h3',
} as const);
export type Alpn = (typeof ALPN)[keyof typeof ALPN];

export const CONNECTION_ACTION = Object.freeze({
  PAUSE: 'pause',
  RESUME: 'resume',
  RESET: 'reset',
  SUBSCRIPTION: 'subscription',
  DELETE: 'delete',
  LIMITS: 'limits',
  RENAME: 'rename',
  RESET_STATS: 'reset-stats',
} as const);
export type ConnectionAction = (typeof CONNECTION_ACTION)[keyof typeof CONNECTION_ACTION];
export const CONNECTION_ACTIONS: readonly ConnectionAction[] = Object.freeze(Object.values(CONNECTION_ACTION));
export const AUTHORIZATION_CONNECTION_ACTIONS: readonly ConnectionAction[] = Object.freeze([
  CONNECTION_ACTION.PAUSE,
  CONNECTION_ACTION.RESUME,
  CONNECTION_ACTION.RESET,
  CONNECTION_ACTION.DELETE,
  CONNECTION_ACTION.LIMITS,
]);
export const CREDENTIAL_CONNECTION_ACTIONS: readonly ConnectionAction[] = Object.freeze([
  CONNECTION_ACTION.RESET,
  CONNECTION_ACTION.SUBSCRIPTION,
]);

export const SYNC_STATUS = Object.freeze({
  PENDING: 'pending',
  APPLIED: 'applied',
  ERROR: 'error',
} as const);
export type SyncStatus = (typeof SYNC_STATUS)[keyof typeof SYNC_STATUS];

export const COLLECTION_STATUS = Object.freeze({
  LOADING: 'loading',
  READY: 'ready',
  ERROR: 'error',
} as const);
export type CollectionStatus = (typeof COLLECTION_STATUS)[keyof typeof COLLECTION_STATUS];

export const DESTINATION_SUMMARY_STATUS = Object.freeze({
  READY: 'ready',
  EMPTY: 'empty',
} as const);
export type DestinationSummaryStatus = (typeof DESTINATION_SUMMARY_STATUS)[keyof typeof DESTINATION_SUMMARY_STATUS];

export const IP_DETAILS_STATUS = Object.freeze({
  NOT_PUBLIC: 'not-public',
  LOADING: 'loading',
  RATE_LIMITED: 'rate-limited',
  UNAVAILABLE: 'unavailable',
  READY: 'ready',
} as const);
export type IpDetailsStatus = (typeof IP_DETAILS_STATUS)[keyof typeof IP_DETAILS_STATUS];

export const REALTIME_RESOURCE = Object.freeze({
  STATUS: 'status',
  USERS: 'users',
  CONNECTIONS: 'connections',
} as const);
export type RealtimeResource = (typeof REALTIME_RESOURCE)[keyof typeof REALTIME_RESOURCE];

export const GATEWAY_EVENT = Object.freeze({
  STATUS: 'status',
  USERS: 'users',
  CONNECTIONS: 'connections',
  HEARTBEAT: 'heartbeat',
  SESSION_REVOKED: 'session-revoked',
} as const);
export type GatewayEvent = (typeof GATEWAY_EVENT)[keyof typeof GATEWAY_EVENT];

export const REALTIME_ERROR_CODE = Object.freeze({
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHORIZED: 'UNAUTHORIZED',
  UNAVAILABLE: 'UNAVAILABLE',
} as const);
export type RealtimeErrorCode = (typeof REALTIME_ERROR_CODE)[keyof typeof REALTIME_ERROR_CODE];

export const REJECTION_REASON = Object.freeze({
  IP_BLOCKED: 'ip_blocked',
  IP_LIMIT: 'ip_limit',
  CLIENT_IP_UNAVAILABLE: 'client_ip_unavailable',
  CREDENTIAL_UNAVAILABLE: 'credential_unavailable',
  UNKNOWN_TUNNEL_PATH: 'unknown_tunnel_path',
  UNKNOWN_GRPC_TUNNEL: 'unknown_grpc_tunnel',
  UNKNOWN_XHTTP_TUNNEL: 'unknown_xhttp_tunnel',
  UNKNOWN_HTTPUPGRADE_TUNNEL: 'unknown_httpupgrade_tunnel',
  UNKNOWN_UPSTREAM_ROUTE: 'unknown_upstream_route',
  AUTHORIZATION_OR_PROXY_FAILURE: 'authorization_or_proxy_failure',
  XHTTP_PACKET_WINDOW: 'xhttp_packet_window',
  XHTTP_SESSION_LIMIT: 'xhttp_session_limit',
  XHTTP_PAIRING_TIMEOUT: 'xhttp_pairing_timeout',
  XHTTP_SESSION_IP_MISMATCH: 'xhttp_session_ip_mismatch',
  XHTTP_DUPLICATE_DOWNLOAD: 'xhttp_duplicate_download',
  XHTTP_DUPLICATE_OR_MIXED_UPLOAD: 'xhttp_duplicate_or_mixed_upload',
  XHTTP_DUPLICATE_PACKET: 'xhttp_duplicate_packet',
  XHTTP_PACKET_TOO_LARGE: 'xhttp_packet_too_large',
  XHTTP_PACKET_BUFFER_LIMIT: 'xhttp_packet_buffer_limit',
  XHTTP_PACKET_TIMEOUT: 'xhttp_packet_timeout',
} as const);
export type RejectionReason = (typeof REJECTION_REASON)[keyof typeof REJECTION_REASON];

export const CLOSE_REASON = Object.freeze({
  IP_BLOCKED: 'ip_blocked',
  GATEWAY_SHUTDOWN: 'gateway_shutdown',
  SUBSCRIPTION_DISABLED: 'subscription_disabled',
  SUBSCRIPTION_STATE_CHANGED: 'subscription_state_changed',
  SUBSCRIPTION_SYNC_FAILED: 'subscription_sync_failed',
  SUBSCRIPTION_NOT_FOUND: 'subscription_not_found',
  GRPC_SYNC_FAILED: 'grpc_sync_failed',
} as const);
export type CloseReason = (typeof CLOSE_REASON)[keyof typeof CLOSE_REASON];

export const transportSyncFailedReason = (transport: string): string => `${transport}_sync_failed`;

export const UNKNOWN = 'unknown';

export const RESOURCE_RANGE = Object.freeze({
  M5: '5m',
  M15: '15m',
  H1: '1h',
  H6: '6h',
  H24: '24h',
} as const);
export type ResourceRange = (typeof RESOURCE_RANGE)[keyof typeof RESOURCE_RANGE];

export const TRAFFIC_HISTORY_RANGE = Object.freeze({
  H6: '6h',
  H24: '24h',
  D7: '7d',
  D30: '30d',
} as const);
export type TrafficHistoryRange = (typeof TRAFFIC_HISTORY_RANGE)[keyof typeof TRAFFIC_HISTORY_RANGE];

export const DIAGNOSTICS_EVENT_TYPE = Object.freeze({
  REJECTED: 'rejected',
  CLOSED: 'closed',
} as const);
export type DiagnosticsEventType = (typeof DIAGNOSTICS_EVENT_TYPE)[keyof typeof DIAGNOSTICS_EVENT_TYPE];

export const DIAGNOSTICS_SEVERITY = Object.freeze({
  INFO: 'info',
  WARNING: 'warning',
} as const);
export type DiagnosticsSeverity = (typeof DIAGNOSTICS_SEVERITY)[keyof typeof DIAGNOSTICS_SEVERITY];

export const DIAGNOSTICS_SIDE = Object.freeze({
  CLIENT_FACING: 'client-facing',
  UPSTREAM: 'upstream',
  GATEWAY: 'gateway',
} as const);
export type DiagnosticsSide = (typeof DIAGNOSTICS_SIDE)[keyof typeof DIAGNOSTICS_SIDE];
