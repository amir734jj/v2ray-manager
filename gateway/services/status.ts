import { randomUUID } from 'node:crypto';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import { LRUCache } from 'lru-cache';
import type { Logger } from 'pino';
import { GATEWAY_EVENT, IP_DETAILS_STATUS, TRANSPORT, UNKNOWN } from '../shared';
import {
  createTrafficMeter,
  type GroupSnapshot,
  type TrafficMeasurement,
  type TrafficSocket,
  listAccounts,
  type Accounts,
  IpDetails,
  createConnectionService,
} from './index.ts';
import { createResourceMeter, gatewayEvents } from './index.ts';
// Imported from ./generator.ts rather than the ./index.ts barrel: the barrel is
// also this module's parent, and generator.ts awaits the static config, so
// going through the barrel evaluates this module before `protocols` exists.
import { protocols } from './generator.ts';
import type { PublicUser, ResourceSample } from '../database';

type V2RayMemory = { sampledAt: string | null; allocBytes: number | null; sysBytes: number | null };
type V2RayStatsSample = {
  sampledAt?: string | null;
  memory?: { allocBytes?: number | null; sysBytes?: number | null } | null;
};

export type ResourceHistoryRecorder = { record: (sample: ResourceSample) => Promise<unknown> };

const startedAt = DateTime.now();
const traffic = createTrafficMeter();
const resources = createResourceMeter();
let resourceRecording: { history: ResourceHistoryRecorder; logger: Logger } | null = null;
let pendingResourceWrite: Promise<void> | null = null;
let resourceRecordingError: string | null = null;
let v2rayMemory: V2RayMemory = { sampledAt: null, allocBytes: null, sysBytes: null };

export function recordV2rayStats(sample: V2RayStatsSample): void {
  v2rayMemory = {
    sampledAt: sample.sampledAt ?? null,
    allocBytes: sample.memory?.allocBytes ?? null,
    sysBytes: sample.memory?.sysBytes ?? null,
  };
}

export function getResourceRecordingError(): string | null {
  return resourceRecordingError;
}

export function startResourceRecording(history: ResourceHistoryRecorder, logger: Logger): void {
  resourceRecording = { history, logger };
}

export async function stopResourceRecording(): Promise<void> {
  resourceRecording = null;
  await pendingResourceWrite;
}

function recordResources() {
  if (!resourceRecording) return;
  const { history, logger } = resourceRecording;
  if (pendingResourceWrite) {
    resourceRecordingError = 'A resource history sample was skipped; check gateway logs';
    logger.warn('Resource history sample skipped: previous write is still running');
    return;
  }
  const { cpuPercent, memory } = resources.snapshot();
  const { uploadBytesPerSecond, downloadBytesPerSecond } = traffic.rates();
  if (cpuPercent === null) return;
  const totals = connectionTotals();
  const sample: ResourceSample = {
    timestamp: DateTime.now().toMillis(),
    cpuPercent,
    rssBytes: memory.rssBytes,
    heapUsedBytes: memory.heapUsedBytes,
    heapTotalBytes: memory.heapTotalBytes,
    openClientSockets: totals.active,
    connectionAttempts: totals.total,
    proxyFailures: totals.errors,
    ...(uploadBytesPerSecond === null ? {} : { uploadBytesPerSecond }),
    ...(downloadBytesPerSecond === null ? {} : { downloadBytesPerSecond }),
  };
  pendingResourceWrite = history
    .record(sample)
    .then(() => {
      resourceRecordingError = null;
    })
    .catch((error) => {
      resourceRecordingError = 'Resource history recording failed; check gateway logs';
      logger.error({ err: error }, 'Resource history recording failed');
    })
    .finally(() => {
      pendingResourceWrite = null;
    });
}

setInterval(() => {
  traffic.sample();
  resources.sample();
  recordResources();
  gatewayEvents.emit(GATEWAY_EVENT.STATUS);
  gatewayEvents.emit(GATEWAY_EVENT.HEARTBEAT);
}, 5000).unref();

export type ConnectionCounter = {
  transport: string;
  protocol: string;
  active: number;
  total: number;
  errors: number;
};

const counters: ConnectionCounter[] = lodash.map(protocols, (protocol) => ({
  transport: TRANSPORT.WS,
  protocol,
  active: 0,
  total: 0,
  errors: 0,
}));
counters.push(
  ...lodash.map(protocols, (protocol) => ({
    transport: TRANSPORT.GRPC,
    protocol,
    active: 0,
    total: 0,
    errors: 0,
  })),
);

export function registerTransport(transport: string): void {
  if (lodash.some(counters, (item) => item.transport === transport)) return;
  counters.push(
    ...lodash.map(protocols, (protocol) => ({
      transport,
      protocol,
      active: 0,
      total: 0,
      errors: 0,
    })),
  );
}

type CountryRow = { code: string; name: string; active: number; total: number; errors: number };
type CountryStats = { row: CountryRow; active: number; total: number; errors: number };
type TrackedClient = {
  connectionId: string;
  tunnelId: string | undefined;
  ip: string;
  protocol: string;
  transport: string;
  userAgent: string;
  connectedAt: string;
};
type ClientStats = { traffic: TrafficMeasurement; country: CountryStats };

const countries = new Map<string, CountryRow>();
const pendingCountries = new LRUCache<string, CountryStats>({ max: 2000, ttl: 24 * 60 * 60 * 1000 });
const clients = new Map<TrackedClient, ClientStats>();
const countryNames = new Intl.DisplayNames(['en'], { type: 'region' });
export const MAX_CLIENT_DETAILS = 1000;
export const MAX_USER_AGENT_LENGTH = 256;

function connectionTotals(): { active: number; total: number; errors: number } {
  return {
    active: lodash.sumBy(counters, 'active'),
    total: lodash.sumBy(counters, 'total'),
    errors: lodash.sumBy(counters, 'errors'),
  };
}

function countryCode(value: unknown): string {
  return lodash.isString(value) && /^(?:[A-Z]{2}|T1)$/.test(value) && value !== 'XX' ? value : UNKNOWN;
}

function countryCounter(code: string): CountryRow {
  const existing = countries.get(code);
  if (existing) return existing;
  let name = code === UNKNOWN ? 'Unknown' : (countryNames.of(code) ?? code);
  if (code === 'T1') name = 'Tor';
  const row: CountryRow = {
    code,
    name,
    active: 0,
    total: 0,
    errors: 0,
  };
  countries.set(code, row);
  return row;
}

function countryRecord(country: string | null | undefined, ip: string | undefined): CountryStats {
  const code = countryCode(country);
  if (code === UNKNOWN && ip) {
    const existing = pendingCountries.get(ip);
    if (existing) return existing;
  }
  const record: CountryStats = {
    row: countryCounter(code),
    active: 0,
    total: 0,
    errors: 0,
  };
  if (code === UNKNOWN && ip) pendingCountries.set(ip, record);
  return record;
}

function resolveCountries(ipDetails: IpDetails | undefined) {
  if (!ipDetails) return;
  for (const [ip, record] of pendingCountries) {
    const details = ipDetails.lookup(ip);
    const code = details.status === IP_DETAILS_STATUS.READY ? countryCode(details.countryCode) : UNKNOWN;
    if (code !== UNKNOWN) {
      const row = countryCounter(code);
      for (const field of ['active', 'total', 'errors'] as const) {
        record.row[field] -= record[field];
        row[field] += record[field];
      }
      record.row = row;
      pendingCountries.delete(ip);
    }
  }
}

export type TrackConnectionOptions = {
  country?: string | null;
  ip?: string | null;
  userAgent?: string;
  tunnelId?: string;
  subscriptionName?: string;
  connectionId?: string;
  connectedAt?: string;
  bufferedBytes?: number;
};

export function trackConnection(
  transport: string,
  protocol: string,
  connection: TrafficSocket,
  {
    country,
    ip,
    userAgent,
    tunnelId,
    subscriptionName,
    connectionId = randomUUID(),
    connectedAt = DateTime.now().toUTC().toISO()!,
    bufferedBytes = 0,
  }: TrackConnectionOptions = {},
): () => void {
  const counter = lodash.find(counters, (item) => item.transport === transport && item.protocol === protocol);
  if (!counter) throw new Error(`Unknown connection transport: ${transport}/${protocol}`);
  const countryStats = countryRecord(country, ip ?? undefined);
  const client: TrackedClient | null =
    clients.size < MAX_CLIENT_DETAILS
      ? {
          connectionId,
          tunnelId,
          ip: ip ?? UNKNOWN,
          protocol,
          transport,
          userAgent:
            lodash.isString(userAgent) && userAgent.trim() ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : 'Unknown',
          connectedAt,
        }
      : null;
  const clientTraffic = traffic.track(connection, bufferedBytes, Boolean(client), {
    groupId: tunnelId,
    connectedAt,
    protocol,
    transport,
    subscriptionName,
  });
  if (client && clientTraffic) clients.set(client, { traffic: clientTraffic, country: countryStats });
  for (const row of [counter, countryStats, countryStats.row]) {
    row.active += 1;
    row.total += 1;
  }
  gatewayEvents.emit(GATEWAY_EVENT.STATUS);
  if (tunnelId) gatewayEvents.emit(GATEWAY_EVENT.CONNECTIONS);
  connection.once('close', () => {
    counter.active -= 1;
    countryStats.active -= 1;
    countryStats.row.active -= 1;
    if (client) clients.delete(client);
    gatewayEvents.emit(GATEWAY_EVENT.STATUS);
    if (tunnelId) gatewayEvents.emit(GATEWAY_EVENT.CONNECTIONS);
  });
  let failed = false;
  return () => {
    if (!failed) {
      counter.errors += 1;
      countryStats.errors += 1;
      countryStats.row.errors += 1;
      gatewayEvents.emit(GATEWAY_EVENT.STATUS);
    }
    failed = true;
  };
}

type ClientGroup = {
  ip: string;
  active: number;
  countries: Map<string, { code: string; name: string }>;
  protocols: Set<string>;
  protocolTransports: Map<string, { protocol: string; transport: string }>;
  traffic: { uploadBytesPerSecond: number | null; downloadBytesPerSecond: number | null; sampledSockets: number };
};

export function snapshot(ipDetails: IpDetails | undefined, includeSubscriptions = false) {
  resolveCountries(ipDetails);
  const totals = connectionTotals();
  const activeClients = lodash.map(Array.from(clients), ([client, { traffic: clientTraffic, country }]) => {
    const { tunnelId, ...details } = client;
    return {
      ...details,
      countryCode: country.row.code,
      countryName: country.row.name,
      ...(includeSubscriptions ? { subscriptionId: tunnelId ?? null } : {}),
      traffic: clientTraffic.snapshot(),
      elapsedSeconds: Math.max(
        0,
        Math.floor(DateTime.now().diff(DateTime.fromISO(client.connectedAt), 'seconds').seconds),
      ),
    };
  });
  const groups = new Map<string, ClientGroup>();
  for (const client of activeClients) {
    let group = groups.get(client.ip);
    if (!group) {
      group = {
        ip: client.ip,
        active: 0,
        countries: new Map(),
        protocols: new Set(),
        protocolTransports: new Map(),
        traffic: { uploadBytesPerSecond: null, downloadBytesPerSecond: null, sampledSockets: 0 },
      };
      groups.set(client.ip, group);
    }
    group.active += 1;
    group.countries.set(client.countryCode, { code: client.countryCode, name: client.countryName });
    group.protocols.add(client.protocol);
    group.protocolTransports.set(`${client.protocol}:${client.transport}`, {
      protocol: client.protocol,
      transport: client.transport,
    });
    if (client.traffic.intervalSeconds !== null) group.traffic.sampledSockets += 1;
    for (const field of ['uploadBytesPerSecond', 'downloadBytesPerSecond'] as const) {
      const value = client.traffic[field];
      if (value !== null) {
        group.traffic[field] = (group.traffic[field] ?? 0) + value;
      }
    }
  }
  return {
    startedAt: startedAt.toUTC().toISO()!,
    uptimeSeconds: Math.max(0, Math.floor(DateTime.now().diff(startedAt, 'seconds').seconds)),
    totals,
    traffic: traffic.snapshot(),
    resources: resources.snapshot(),
    v2rayMemory: { ...v2rayMemory },
    connections: counters,
    countries: lodash.orderBy(Array.from(countries.values()), ['total', 'code'], ['desc', 'asc']),
    clients: activeClients,
    clientDetails: {
      limit: MAX_CLIENT_DETAILS,
      shown: activeClients.length,
      omitted: totals.active - activeClients.length,
    },
    clientGroups: lodash.sortBy(
      lodash.map(Array.from(groups.values()), (group) => ({
        ip: group.ip,
        active: group.active,
        countries: lodash.sortBy(Array.from(group.countries.values()), 'code'),
        protocols: lodash.sortBy(Array.from(group.protocols)),
        protocolTransports: lodash.sortBy(Array.from(group.protocolTransports.values()), ['protocol', 'transport']),
        traffic: group.traffic,
        ipDetails: ipDetails ? ipDetails.lookup(group.ip) : { status: IP_DETAILS_STATUS.UNAVAILABLE },
      })),
      'ip',
    ),
  };
}

export function statusSnapshot(
  blocklist: { list: () => string[] } | null | undefined,
  ipDetails: IpDetails | undefined,
  admin = false,
  diagnostics?: () => unknown,
) {
  return {
    ...snapshot(ipDetails, admin),
    blockedIPs: blocklist ? blocklist.list() : [],
    blocklistAvailable: Boolean(blocklist),
    ...(admin && diagnostics ? { diagnostics: diagnostics() } : {}),
  };
}

export async function usersSnapshot(accounts: Pick<Accounts, 'users'>): Promise<{ users: PublicUser[] }> {
  return { users: await listAccounts(accounts) };
}

export function tunnelActivitySnapshot(id: string): GroupSnapshot {
  return traffic.groupSnapshot(id);
}

type ConnectionService = ReturnType<typeof createConnectionService>;
type ConnectionListResult = Awaited<ReturnType<ConnectionService['list']>>;

export async function connectionsSnapshot(tunnels?: Pick<ConnectionService, 'list'>) {
  const state: Pick<ConnectionListResult, 'connections' | 'error'> & Partial<ConnectionListResult> = tunnels
    ? await tunnels.list()
    : { connections: [], error: 'Tunnel management is unavailable' };
  if (!lodash.isArray(state.connections)) throw new TypeError('Invalid subscription snapshot');
  return {
    connections: lodash.map(state.connections, ({ savedActivity, ...connection }) => {
      const gateway = traffic.groupSnapshot(connection.id);
      return {
        ...connection,
        gateway: {
          ...gateway,
          lastTrafficAt: gateway.lastTrafficAt ?? savedActivity?.lastTrafficAt ?? null,
          lastConnectedSince: gateway.lastConnectedSince ?? savedActivity?.connectedSince ?? null,
        },
      };
    }),
    tunnelError: state.error,
    coreStats: state.coreStats ?? null,
    destinationStats: state.destinationStats ?? null,
    destinationRetentionHours: state.destinationRetentionHours ?? null,
  };
}
