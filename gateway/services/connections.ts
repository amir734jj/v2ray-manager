import { createHash, randomUUID } from 'node:crypto';
import createError from 'http-errors';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import PQueue from 'p-queue';
import type { Logger } from 'pino';
import {
  createClientConfigs,
  createConnectionUrls,
  createGrpcProfiles,
  createHttpUpgradeProfiles,
  createV2rayNgSubscriptionProfiles,
  createXhttpProfiles,
  protocols,
  shadowsocksMethod,
  validateHost,
  type ConnectionIdentity,
  type V2RayConfig,
  createDestinationSummary,
  GroupSnapshot,
} from './index.ts';
import { BACKGROUND_WORKER_MESSAGE, publicConnection } from '../database';
import type {
  initializeTunnelConnections,
  ConnectionListRow,
  createBackgroundWorker,
  DestinationListEntry,
  DestinationSummary,
  TrafficCounterValue,
  TrafficSnapshot,
} from '../database';
import { isIpLimitReached, parseTunnelPath } from '../proxy';
import { createDestinationMonitor, recordV2rayStats, errorCode, originalErrorCode } from './index.ts';
import type { V2RayApi } from '../v2ray-api';
import { isSubscriptionToken, isUuid, parseDestinationCursor, parseIpLimit, parseSubscriptionName } from '../schema';
import {
  AUTHORIZATION_CONNECTION_ACTIONS,
  CLOSE_REASON,
  COLLECTION_STATUS,
  CONNECTION_ACTION,
  CONNECTION_ACTIONS,
  CREDENTIAL_CONNECTION_ACTIONS,
  PROTOCOL,
  SYNC_STATUS,
  TRANSPORT,
  transportSyncFailedReason,
  type CollectionStatus,
  type ConnectionAction,
  type ExtraTransport,
} from '../shared';

type ConnectionsStore = Awaited<ReturnType<typeof initializeTunnelConnections>>;
type ConnectionRecord = NonNullable<Awaited<ReturnType<ConnectionsStore['findById']>>>;
type WorkerClient = Awaited<ReturnType<typeof createBackgroundWorker>>;
type TrafficUsageApi = WorkerClient['trafficUsage'];
type SubscriptionActivityApi = WorkerClient['subscriptionActivity'];
type DestinationsApi = WorkerClient['destinations'];
type DestinationSummaryService = ReturnType<typeof createDestinationSummary>;
type TransportHosts = Partial<Record<ExtraTransport, string>>;
type CoreStats = {
  status: CollectionStatus;
  sampledAt: string | null;
  uptimeSeconds: number | null;
  error: string | null;
};
type Authorization = { id: string; name: string; maxConcurrentIps: number };
export type AuthorizedTunnel = Authorization & { protocol: string; upstreamPort?: number };
type ListingValue = {
  rows: ConnectionListRow[];
  recentDestinations: Map<string, DestinationListEntry[]>;
  destinationSummaries: Map<string, DestinationSummary>;
};
type ExtraProfile = { key: string; link: string; config: V2RayConfig };

export type ConnectionServiceOptions = {
  connections: ConnectionsStore;
  api: V2RayApi;
  host: string | undefined;
  grpcHost?: string;
  httpUpgradeHost?: string;
  xhttpHost?: string;
  disconnect: (id: string, reason?: string, transport?: string, protocol?: string) => void;
  listIps: (id: string) => string[];
  trafficUsage: TrafficUsageApi;
  subscriptionActivity: SubscriptionActivityApi;
  destinations: DestinationsApi;
  destinationSummary: DestinationSummaryService;
  activitySnapshot: (id: string) => GroupSnapshot;
  logger: Logger;
  onChange?: () => void;
};

const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

function subscriptionConfig(connection: ConnectionIdentity): V2RayConfig {
  return {
    inbounds: lodash.map(protocols, (protocol) => ({
      protocol,
      tag: `${protocol}-${connection.id.slice(0, 8)}`,
      settings:
        protocol === PROTOCOL.SHADOWSOCKS
          ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
          : {
              clients: [
                protocol === PROTOCOL.TROJAN
                  ? { password: connection.credential }
                  : { id: connection.credential, alterId: 0 },
              ],
            },
      streamSettings: { network: TRANSPORT.WS, wsSettings: { path: `/${protocol}/${connection.credential}` } },
    })),
  };
}

const extraTransports: Record<ExtraTransport, { label: string }> = {
  [TRANSPORT.HTTPUPGRADE]: { label: 'HTTPUpgrade' },
  [TRANSPORT.XHTTP]: { label: 'XHTTP' },
};

function extraTransportProfiles(
  connection: ConnectionIdentity,
  { [TRANSPORT.HTTPUPGRADE]: httpupgrade, [TRANSPORT.XHTTP]: xhttp }: TransportHosts = {},
): ExtraProfile[] {
  const profiles: ExtraProfile[] = httpupgrade
    ? lodash.map(lodash.toPairs(createHttpUpgradeProfiles(connection, httpupgrade)), ([protocol, profile]) => ({
        key: `${protocol}-${TRANSPORT.HTTPUPGRADE}`,
        ...profile,
      }))
    : [];
  if (xhttp) {
    for (const [key, profile] of Object.entries(createXhttpProfiles(connection, xhttp)))
      profiles.push({ key, ...profile });
  }
  return profiles;
}

function subscriptionProfiles(
  connection: ConnectionIdentity,
  host: string,
  client = '',
  grpcHost?: string,
  transportHosts: TransportHosts = {},
): { key: string; link: string }[] {
  const urls = createConnectionUrls(subscriptionConfig(connection), host, { client });
  const profiles = lodash.sortBy(
    lodash.map(lodash.toPairs(urls), ([key, link]) => ({ key, link })),
    'link',
  );
  if (grpcHost) {
    for (const [protocol, profile] of Object.entries(createGrpcProfiles(connection, grpcHost))) {
      profiles.push({ key: `${protocol}-grpc`, link: profile.link });
    }
  }
  for (const { key, link } of extraTransportProfiles(connection, transportHosts)) profiles.push({ key, link });
  return profiles;
}

function subscriptionClientConfigs(
  connection: ConnectionIdentity,
  host: string,
  grpcHost?: string,
  transportHosts: TransportHosts = {},
): Record<string, V2RayConfig> {
  const configs = createClientConfigs(subscriptionConfig(connection), host);
  if (grpcHost) {
    for (const [protocol, profile] of Object.entries(createGrpcProfiles(connection, grpcHost))) {
      configs[`${protocol}-grpc`] = profile.config;
    }
  }
  for (const { key, config } of extraTransportProfiles(connection, transportHosts)) configs[key] = config;
  return configs;
}

export function subscriptionContent(
  connection: ConnectionIdentity,
  host: string,
  client = '',
  grpcHost?: string,
  transportHosts: TransportHosts = {},
): string {
  return Buffer.from(
    `${lodash.join(
      lodash.map(subscriptionProfiles(connection, host, client, grpcHost, transportHosts), ({ link }) => link),
      '\n',
    )}\n`,
  ).toString('base64');
}

export function createConnectionService({
  connections,
  api,
  host: configuredHost,
  grpcHost,
  httpUpgradeHost,
  xhttpHost,
  disconnect,
  listIps,
  trafficUsage,
  subscriptionActivity,
  destinations,
  destinationSummary,
  activitySnapshot,
  logger,
  onChange: notifyChange = () => {},
}: ConnectionServiceOptions) {
  const host = validateHost(configuredHost);
  if (grpcHost) validateHost(grpcHost);
  const transportHosts: TransportHosts = {};
  if (httpUpgradeHost) transportHosts[TRANSPORT.HTTPUPGRADE] = httpUpgradeHost;
  if (xhttpHost) transportHosts[TRANSPORT.XHTTP] = xhttpHost;
  for (const transportHost of Object.values(transportHosts)) validateHost(transportHost);
  const enabledTransports: ExtraTransport[] = Object.keys(transportHosts) as ExtraTransport[];
  const transportCredentials = new Map<ExtraTransport, Map<string, string>>(
    lodash.map(enabledTransports, (transport): [ExtraTransport, Map<string, string>] => [transport, new Map()]),
  );
  const transportErrors = new Map<ExtraTransport, Set<string>>(
    lodash.map(enabledTransports, (transport): [ExtraTransport, Set<string>] => [transport, new Set()]),
  );
  const transportShadowsocksPrepared = new Set<ExtraTransport>();
  const queue = new PQueue({ concurrency: 1 });
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let statsTimer: ReturnType<typeof setTimeout> | undefined;
  let activityTimer: ReturnType<typeof setTimeout> | undefined;
  let destinationTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingActivity: Promise<unknown> | null = null;
  let pendingDestinations: Promise<unknown> | null = null;
  const statsQueue = new PQueue({ concurrency: 1 });
  let reconciliationError: string | null = null;
  let activityError: string | null = null;
  let coreStats: CoreStats = {
    status: COLLECTION_STATUS.LOADING,
    sampledAt: null,
    uptimeSeconds: null,
    error: null,
  };
  let collectionFailed = false;
  let overflowError: string | null = null;
  let coreCounters = new Map<string, { uploadBytes: string; downloadBytes: string }>();
  const blocked = new Set<string>();
  const appliedCredentials = new Map<string, string>();
  const grpcCredentials = new Map<string, string>();
  const grpcErrors = new Set<string>();
  const authorizations = new Map<string, Authorization>();
  const authorizationCredentials = new Map<string, string>();
  let authorizationReady = false;
  let shadowsocksPrepared = false;
  let grpcShadowsocksPrepared = false;
  let listingCache: { value: ListingValue; expiresAt: number } | null = null;
  let pendingListing: { version: number; promise: Promise<ListingValue> } | null = null;
  let listingVersion = 0;
  const destinationMonitor = createDestinationMonitor({
    api,
    store: destinations,
    listIds: async () => lodash.map(await listRows(), (row) => row.id),
    logger,
    onChange,
  });
  trafficUsage.subscribe((event) => {
    if (event.type === BACKGROUND_WORKER_MESSAGE.SAMPLE) {
      applyStats(event.result);
    } else if (event.type === BACKGROUND_WORKER_MESSAGE.FAILURE) {
      statsFailed(event.error, false, event.overflow);
    }
  });

  function onChange() {
    listingCache = null;
    listingVersion += 1;
    notifyChange();
  }

  async function databaseListing(): Promise<ListingValue> {
    if (listingCache && listingCache.expiresAt > DateTime.now().toMillis()) return listingCache.value;
    if (pendingListing?.version === listingVersion) return pendingListing.promise;
    const version = listingVersion;
    const promise = (async (): Promise<ListingValue> => {
      const rows = await listRows();
      const recentDestinations = await destinations.listMany(lodash.map(rows, (row) => row.id));
      const destinationSummaries = await destinationSummary.summarize(
        recentDestinations,
        destinations.getRetentionHours(),
      );
      const value: ListingValue = { rows, recentDestinations, destinationSummaries };
      if (version === listingVersion) {
        listingCache = { value, expiresAt: DateTime.now().plus({ seconds: 5 }).toMillis() };
      }
      return value;
    })();
    const request = { version, promise };
    pendingListing = request;
    try {
      return await promise;
    } finally {
      if (pendingListing === request) pendingListing = null;
    }
  }

  function revokeAuthorization(id: string) {
    const credential = authorizationCredentials.get(id);
    if (credential !== undefined) authorizations.delete(credential);
    authorizationCredentials.delete(id);
  }

  function cacheAuthorization(row: ConnectionRecord) {
    revokeAuthorization(row.id);
    if (stopping || !row.enabled || row.syncStatus !== SYNC_STATUS.APPLIED) return;
    authorizations.set(row.credential, { id: row.id, name: row.name, maxConcurrentIps: row.maxConcurrentIps });
    authorizationCredentials.set(row.id, row.credential);
  }

  function clearAuthorizations() {
    authorizationReady = false;
    authorizations.clear();
    authorizationCredentials.clear();
  }

  async function guarded<T>(operation: () => T | Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const { status } = error as { status?: unknown };
      if (lodash.isInteger(status)) throw error;
      logger.error(
        {
          errorName: lodash.isError(error) ? error.name : undefined,
          errorCode: originalErrorCode(error) ?? errorCode(error),
        },
        'Tunnel management operation failed',
      );
      throw createError(503, 'Tunnel management failed; check gateway logs. Changes may have been saved.');
    }
  }

  function exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    return queue.add(() => guarded(operation));
  }

  function statsOperation<T>(operation: () => T | Promise<T>): Promise<T> {
    return statsQueue.add(operation);
  }

  function subscriptionUrl(token: string): string {
    return `https://${host}/subscriptions/${token}`;
  }

  async function find(id: string): Promise<ConnectionRecord> {
    if (!isUuid(id)) throw createError(400, 'Invalid connection ID');
    const row = await connections.findById(id);
    if (!row) {
      revokeAuthorization(id);
      disconnect(id, CLOSE_REASON.SUBSCRIPTION_NOT_FOUND);
      throw createError(404, 'Connection not found');
    }
    return row;
  }

  function ensureAvailable(row: ConnectionRecord) {
    if (!row.enabled) throw createError(403, 'This connection is paused');
    if (row.syncStatus !== SYNC_STATUS.APPLIED || blocked.has(row.id))
      throw createError(503, 'This connection is awaiting synchronization');
  }

  async function findSubscription(token: string): Promise<ConnectionRecord> {
    if (!isSubscriptionToken(token)) throw createError(404, 'Subscription not found');
    const row = await connections.findBySubscriptionTokenHash(tokenHash(token));
    if (!row) throw createError(404, 'Subscription not found');
    ensureAvailable(row);
    return row;
  }

  function authorizedSubscription<T>(token: string, createResponse: (row: ConnectionRecord) => T): Promise<T> {
    return guarded(async () => createResponse(await findSubscription(token)));
  }

  async function apply(row: ConnectionRecord): Promise<void> {
    try {
      if (appliedCredentials.get(row.id) !== row.credential || !row.enabled) {
        for (const protocol of protocols) await api.remove(protocol, row);
      }
      if (row.enabled) {
        for (const protocol of protocols) await api.add(protocol, row);
      }
      appliedCredentials.set(row.id, row.credential);
      if (row.syncStatus !== SYNC_STATUS.APPLIED || row.syncError) {
        await connections.update(row, { syncStatus: SYNC_STATUS.APPLIED, syncError: null });
        onChange();
      }
      cacheAuthorization(row);
    } catch (error) {
      const message = 'Live V2Ray update failed; access is blocked until synchronization succeeds.';
      revokeAuthorization(row.id);
      disconnect(row.id, CLOSE_REASON.SUBSCRIPTION_SYNC_FAILED);
      logger.error(
        {
          connectionId: row.id,
          errorName: lodash.isError(error) ? error.name : undefined,
          errorCode: originalErrorCode(error) ?? errorCode(error),
        },
        'Tunnel credential synchronization failed',
      );
      await connections.update(row, { syncStatus: SYNC_STATUS.ERROR, syncError: message });
      onChange();
      throw createError(503, message);
    }
    if (grpcHost) {
      for (const protocol of protocols) {
        const key = `${protocol}:${row.id}`;
        try {
          if (protocol === PROTOCOL.SHADOWSOCKS && !grpcShadowsocksPrepared) {
            throw createError(503, 'gRPC Shadowsocks listeners are awaiting cleanup');
          }
          if (grpcCredentials.get(key) !== row.credential || !row.enabled) await api.removeGrpc(protocol, row);
          if (row.enabled) {
            await api.addGrpc(protocol, row);
            grpcCredentials.set(key, row.credential);
          } else {
            grpcCredentials.delete(key);
          }
          grpcErrors.delete(key);
        } catch (error) {
          grpcCredentials.delete(key);
          grpcErrors.add(key);
          disconnect(row.id, CLOSE_REASON.GRPC_SYNC_FAILED, TRANSPORT.GRPC, protocol);
          logger.error(
            {
              connectionId: row.id,
              protocol,
              errorName: lodash.isError(error) ? error.name : undefined,
              errorCode: originalErrorCode(error) ?? errorCode(error),
            },
            'gRPC credential synchronization failed; WebSocket access is unaffected',
          );
          onChange();
        }
      }
    }
    for (const transport of enabledTransports) {
      const credentials = transportCredentials.get(transport) as Map<string, string>;
      const errors = transportErrors.get(transport) as Set<string>;
      const { label } = extraTransports[transport];
      for (const protocol of protocols) {
        const key = `${protocol}:${row.id}`;
        try {
          if (protocol === PROTOCOL.SHADOWSOCKS && !transportShadowsocksPrepared.has(transport)) {
            throw createError(503, `${label} Shadowsocks listeners are awaiting cleanup`);
          }
          if (credentials.get(key) !== row.credential || !row.enabled)
            await api.removeTransport(transport, protocol, row);
          if (row.enabled) {
            await api.addTransport(transport, protocol, row);
            credentials.set(key, row.credential);
          } else {
            credentials.delete(key);
          }
          errors.delete(key);
        } catch (error) {
          credentials.delete(key);
          errors.add(key);
          disconnect(row.id, transportSyncFailedReason(transport), transport, protocol);
          logger.error(
            {
              connectionId: row.id,
              protocol,
              transport,
              errorName: lodash.isError(error) ? error.name : undefined,
              errorCode: originalErrorCode(error) ?? errorCode(error),
            },
            `${label} credential synchronization failed; WebSocket access is unaffected`,
          );
          onChange();
        }
      }
    }
  }

  async function reconcile(): Promise<void> {
    const rows = await connections.all();
    if (!lodash.isArray(rows)) throw new TypeError('Invalid subscription reconciliation rows');
    const desired = new Map(lodash.map(rows, (row): [string, ConnectionRecord] => [row.id, row]));
    for (const key of new Set([...grpcCredentials.keys(), ...grpcErrors])) {
      if (!desired.has(key.split(':')[1])) {
        grpcCredentials.delete(key);
        grpcErrors.delete(key);
      }
    }
    for (const transport of enabledTransports) {
      const credentials = transportCredentials.get(transport) as Map<string, string>;
      const errors = transportErrors.get(transport) as Set<string>;
      for (const key of new Set([...credentials.keys(), ...errors])) {
        if (!desired.has(key.split(':')[1])) {
          credentials.delete(key);
          errors.delete(key);
        }
      }
    }
    if (!shadowsocksPrepared) {
      // Clear old listeners before reallocating ports after a gateway-only restart.
      for (const row of rows) await api.remove(PROTOCOL.SHADOWSOCKS, row);
      shadowsocksPrepared = true;
    }
    if (grpcHost && !grpcShadowsocksPrepared) {
      try {
        for (const row of rows) await api.removeGrpc(PROTOCOL.SHADOWSOCKS, row);
        grpcShadowsocksPrepared = true;
      } catch (error) {
        logger.error(
          { errorCode: errorCode(error) },
          'gRPC Shadowsocks cleanup failed; WebSocket access is unaffected',
        );
      }
    }
    for (const transport of enabledTransports) {
      if (!transportShadowsocksPrepared.has(transport)) {
        try {
          for (const row of rows) await api.removeTransport(transport, PROTOCOL.SHADOWSOCKS, row);
          transportShadowsocksPrepared.add(transport);
        } catch (error) {
          logger.error(
            { errorCode: errorCode(error), transport },
            `${extraTransports[transport].label} Shadowsocks cleanup failed; WebSocket access is unaffected`,
          );
        }
      }
    }
    const probe = lodash.find(rows, (row) => row.enabled && appliedCredentials.get(row.id) === row.credential);
    if (probe) await api.probe(probe);
    for (const [id, credential] of [...authorizationCredentials]) {
      const row = desired.get(id);
      if (!row || row.credential !== credential || !row.enabled || row.syncStatus !== SYNC_STATUS.APPLIED) {
        revokeAuthorization(id);
        disconnect(id, CLOSE_REASON.SUBSCRIPTION_STATE_CHANGED);
      } else {
        cacheAuthorization(row);
      }
    }
    let failed = false;
    for (const row of rows) {
      try {
        await apply(row);
      } catch (error) {
        if ((error as { status?: unknown }).status !== 503) throw error;
        failed = true;
      }
    }
    authorizationReady = !stopping;
    reconciliationError = failed
      ? 'Some tunnel credentials could not be synchronized; affected connections are blocked.'
      : null;
    onChange();
  }

  async function scheduleReconciliation(): Promise<void> {
    if (stopping) return;
    try {
      await exclusive(reconcile);
    } catch (error) {
      clearAuthorizations();
      reconciliationError = 'Tunnel reconciliation failed; check gateway logs.';
      logger.error({ err: error }, 'Tunnel reconciliation failed');
      onChange();
    } finally {
      if (!stopping) {
        timer = setTimeout(scheduleReconciliation, 15000);
        timer.unref();
      }
    }
  }

  async function listRows(): Promise<ConnectionListRow[]> {
    const rows = await connections.list();
    if (!lodash.isArray(rows)) throw new TypeError('Invalid subscription list rows');
    return rows;
  }

  function applyStats(saved: TrafficSnapshot) {
    if (
      coreStats.sampledAt &&
      saved.sampledAt &&
      DateTime.fromISO(saved.sampledAt) < DateTime.fromISO(coreStats.sampledAt)
    )
      return;
    coreCounters = saved.counters;
    coreStats = {
      status: collectionFailed || overflowError ? COLLECTION_STATUS.ERROR : COLLECTION_STATUS.READY,
      sampledAt: saved.sampledAt,
      uptimeSeconds: saved.uptimeSeconds,
      error: overflowError ?? (collectionFailed ? coreStats.error : null),
    };
    onChange();
  }

  function statsFailed(error: unknown, collection = false, overflow = false) {
    if (collection) collectionFailed = true;
    if (overflow) {
      overflowError =
        'Traffic history writer queue overflowed; older samples were dropped and traffic history may be incomplete.';
    }
    coreStats = {
      ...coreStats,
      status: COLLECTION_STATUS.ERROR,
      error:
        overflowError ??
        'Traffic totals could not be collected or saved; displayed totals may be stale. Check gateway logs, the embedded metrics store, and the V2Ray StatsService.',
    };
    logger.warn({ err: error }, 'V2Ray traffic collection or persistence failed');
    onChange();
  }

  async function collectStats(resetId?: string): Promise<boolean> {
    try {
      const sample = await api.stats();
      recordV2rayStats(sample);
      const counters = new Map<string, TrafficCounterValue>();
      for (const counter of sample.counters) {
        const match = /^user>>>connection-([a-f0-9-]+)>>>traffic>>>(uplink|downlink)$/.exec(counter.name);
        if (match && isUuid(match[1])) {
          const value = BigInt(counter.value);
          if (value < 0n) throw new RangeError('V2Ray returned a negative user traffic counter');
          const current: TrafficCounterValue = counters.get(match[1]) ?? {};
          current[match[2] === 'uplink' ? 'uploadBytes' : 'downloadBytes'] = value.toString();
          counters.set(match[1], current);
        }
      }
      const rows = await listRows();
      const ids = lodash.map(rows, (row) => row.id);
      collectionFailed = false;
      if (resetId === undefined) trafficUsage.enqueue(sample, counters, ids);
      else applyStats(await trafficUsage.record(sample, counters, ids, resetId));
    } catch (error) {
      statsFailed(error, true);
      return false;
    }
    return true;
  }

  async function collectActivity(): Promise<void> {
    try {
      const rows = await listRows();
      await subscriptionActivity.record(
        lodash.map(rows, (row) => {
          const activity = activitySnapshot(row.id);
          return {
            id: row.id,
            lastTrafficAt: activity.lastTrafficAt,
            connectedSince: activity.lastConnectedSince,
          };
        }),
      );
      activityError = null;
    } catch (error) {
      activityError =
        'Subscription activity timestamps could not be saved; check gateway logs. Saved timestamps may be stale.';
      logger.warn({ err: error }, 'Subscription activity persistence failed');
    }
    onChange();
  }

  async function scheduleStats(): Promise<void> {
    if (stopping) return;
    const pending = statsOperation(() => collectStats());
    try {
      await pending;
    } finally {
      if (!stopping) {
        statsTimer = setTimeout(scheduleStats, 5000);
        statsTimer.unref();
      }
    }
  }

  async function scheduleActivity(): Promise<void> {
    if (stopping) return;
    const pending = collectActivity();
    pendingActivity = pending;
    try {
      await pending;
    } finally {
      pendingActivity = null;
      if (!stopping) {
        activityTimer = setTimeout(scheduleActivity, 5000);
        activityTimer.unref();
      }
    }
  }

  async function scheduleDestinations(): Promise<void> {
    if (stopping) return;
    const pending = destinationMonitor.flush();
    pendingDestinations = pending;
    try {
      await pending;
    } finally {
      pendingDestinations = null;
      if (!stopping) {
        destinationTimer = setTimeout(scheduleDestinations, 5000);
        destinationTimer.unref();
      }
    }
  }

  function bodyField(body: unknown, field: string): unknown {
    if (!lodash.isObject(body)) return undefined;
    return (body as Record<string, unknown>)[field];
  }

  return {
    async start(): Promise<void> {
      const saved = trafficUsage.snapshot();
      coreCounters = saved.counters;
      coreStats = { ...coreStats, sampledAt: saved.sampledAt, uptimeSeconds: saved.uptimeSeconds };
      destinationMonitor.start();
      await Promise.all([scheduleReconciliation(), scheduleStats(), scheduleActivity(), scheduleDestinations()]);
    },
    async close(): Promise<void> {
      stopping = true;
      clearAuthorizations();
      clearTimeout(timer);
      clearTimeout(statsTimer);
      clearTimeout(activityTimer);
      clearTimeout(destinationTimer);
      destinationMonitor.stop();
      await Promise.all([
        queue.onIdle(),
        statsQueue.onIdle(),
        pendingActivity ?? Promise.resolve(),
        pendingDestinations ?? Promise.resolve(),
      ]);
      await destinationMonitor.flush();
      await collectActivity();
      destinationSummary.close();
      api.close();
    },
    async list() {
      return guarded(async () => {
        const { rows, recentDestinations, destinationSummaries } = await databaseListing();
        return {
          connections: lodash.map(rows, (row) => {
            const connectedIps = listIps(row.id);
            return {
              ...publicConnection(row),
              activeIps: connectedIps.length,
              connectedIps,
              savedActivity: subscriptionActivity.snapshot(row.id),
              subscriptionUrl: row.subscriptionToken ? subscriptionUrl(row.subscriptionToken) : null,
              coreTraffic:
                coreStats.sampledAt === null
                  ? null
                  : (coreCounters.get(row.id) ?? { uploadBytes: '0', downloadBytes: '0' }),
              recentDestinations: recentDestinations.get(row.id),
              destinationSummary: destinationSummaries.get(row.id),
            };
          }),
          error:
            lodash.join(
              lodash.compact([
                reconciliationError,
                activityError,
                grpcErrors.size
                  ? 'Some gRPC credentials could not be synchronized; WebSocket access is unaffected. Check gateway logs.'
                  : null,
                ...lodash.map(enabledTransports, (transport) =>
                  (transportErrors.get(transport) as Set<string>).size
                    ? `Some ${extraTransports[transport].label} credentials could not be synchronized; WebSocket access is unaffected. Check gateway logs.`
                    : null,
                ),
              ]),
              ' ',
            ) || null,
          coreStats: { ...coreStats },
          destinationStats: destinationMonitor.status(),
          destinationRetentionHours: destinations.getRetentionHours(),
        };
      });
    },
    async searchDestinations({ q = '', cursor }: { q?: unknown; cursor?: unknown } = {}) {
      if (!lodash.isString(q) || q.length > 253) {
        throw createError(400, 'Destination search must contain at most 253 characters');
      }
      const after = parseDestinationCursor(cursor);
      const query = q.trim().toLowerCase();
      return guarded(async () => {
        const subscriptions = await listRows();
        const names = new Map(lodash.map(subscriptions, (row): [string, string] => [row.id, row.name]));
        const ids = lodash.map(subscriptions, (row) => row.id);
        const recentDestinations = await destinations.listMany(ids);
        const summaries = await destinationSummary.summarize(recentDestinations, destinations.getRetentionHours());
        const result = await destinations.search({
          ids,
          matchingIds: lodash.map(
            lodash.filter(subscriptions, (row) => row.name.toLowerCase().includes(query)),
            (row) => row.id,
          ),
          query,
          after,
        });
        const last = result.rows[result.rows.length - 1];
        return {
          destinations: lodash.map(result.rows, (row) => ({
            subscriptionId: row.connectionId,
            subscriptionName: names.get(row.connectionId),
            domain: row.domain,
            lastSeen: DateTime.fromMillis(Number(row.lastSeen), { zone: 'utc' }).toISO()!,
          })),
          nextCursor:
            result.hasMore && last
              ? Buffer.from(JSON.stringify([Number(last.lastSeen), last.connectionId, last.domain])).toString(
                  'base64url',
                )
              : null,
          destinationSummaries: lodash.map(Array.from(summaries), ([subscriptionId, summary]) => ({
            subscriptionId,
            subscriptionName: names.get(subscriptionId),
            ...summary,
          })),
          destinationStats: destinationMonitor.status(),
          destinationRetentionHours: destinations.getRetentionHours(),
        };
      });
    },
    async trafficHistory(id: string | undefined, range?: unknown) {
      const normalizedRange = lodash.isString(range) || lodash.isUndefined(range) ? range : String(range);
      return guarded(async () => {
        if (id !== undefined) {
          await find(id);
          return { ...(await trafficUsage.history([id], normalizedRange)), coreStats: { ...coreStats } };
        }
        const rows = await listRows();
        const names = new Map(lodash.map(rows, (row): [string, string] => [row.id, row.name]));
        const history = await trafficUsage.history(
          lodash.map(rows, (row) => row.id),
          normalizedRange,
          { breakdown: true },
        );
        return {
          ...history,
          subscriptions: lodash.map(history.subscriptions ?? [], (item) => ({ ...item, name: names.get(item.id) })),
          coreStats: { ...coreStats },
        };
      });
    },
    setDestinationRetention(hours: unknown) {
      return exclusive(async () => {
        await destinations.setRetentionHours(hours);
        onChange();
        return { destinationRetentionHours: destinations.getRetentionHours() };
      });
    },
    create(name: unknown, maxConcurrentIps: unknown = 0) {
      return exclusive(async () => {
        const normalizedName = parseSubscriptionName(name);
        const ipLimit = parseIpLimit(maxConcurrentIps);
        const token = randomUUID();
        const row = await connections.create({
          id: randomUUID(),
          name: normalizedName,
          credential: randomUUID(),
          subscriptionTokenHash: tokenHash(token),
          subscriptionToken: token,
          enabled: true,
          syncStatus: SYNC_STATUS.PENDING,
          maxConcurrentIps: ipLimit,
        });
        onChange();
        await apply(row);
        return { connection: publicConnection(row), subscriptionUrl: subscriptionUrl(token) };
      });
    },
    change(id: string, action: string, body: unknown) {
      return exclusive(async () => {
        if (!lodash.includes(CONNECTION_ACTIONS as readonly string[], action)) {
          throw createError(400, 'Unknown connection action');
        }
        const connectionAction = action as ConnectionAction;
        const changesAuthorization = lodash.includes(AUTHORIZATION_CONNECTION_ACTIONS, connectionAction);
        if (changesAuthorization) blocked.add(id);
        try {
          const row = await find(id);
          const token = lodash.includes(CREDENTIAL_CONNECTION_ACTIONS, connectionAction) ? randomUUID() : null;
          if (connectionAction === CONNECTION_ACTION.RESET_STATS) {
            if (!(await statsOperation(() => collectStats(id)))) {
              throw createError(
                503,
                'Traffic totals could not be reset; check gateway logs and retry. Previously saved totals are unchanged.',
              );
            }
          } else if (connectionAction === CONNECTION_ACTION.RENAME) {
            await connections.update(row, { name: parseSubscriptionName(bodyField(body, 'name')) });
            cacheAuthorization(row);
          } else if (connectionAction === CONNECTION_ACTION.LIMITS) {
            const maxConcurrentIps = parseIpLimit(bodyField(body, 'maxConcurrentIps'));
            revokeAuthorization(id);
            await connections.update(row, { maxConcurrentIps });
            cacheAuthorization(row);
          } else if (connectionAction === CONNECTION_ACTION.SUBSCRIPTION) {
            const newToken = token as string;
            await connections.update(row, {
              subscriptionTokenHash: tokenHash(newToken),
              subscriptionToken: newToken,
            });
          } else {
            revokeAuthorization(id);
            await connections.update(row, {
              ...(connectionAction === CONNECTION_ACTION.RESET
                ? {
                    credential: randomUUID(),
                    subscriptionTokenHash: tokenHash(token as string),
                    subscriptionToken: token as string,
                  }
                : { enabled: connectionAction === CONNECTION_ACTION.RESUME }),
              syncStatus: SYNC_STATUS.PENDING,
              syncError: null,
            });
            if (connectionAction !== CONNECTION_ACTION.RESUME) disconnect(id, `subscription_${connectionAction}`);
            onChange();
            await apply(row);
            if (connectionAction === CONNECTION_ACTION.DELETE) {
              await connections.remove(row);
              await statsQueue.onIdle();
              await trafficUsage.remove(id);
              await subscriptionActivity.remove(id);
              await destinationMonitor.remove(id);
              api.forget(id);
              appliedCredentials.delete(id);
              for (const protocol of protocols) {
                grpcCredentials.delete(`${protocol}:${id}`);
                grpcErrors.delete(`${protocol}:${id}`);
                for (const transport of enabledTransports) {
                  transportCredentials.get(transport)?.delete(`${protocol}:${id}`);
                  transportErrors.get(transport)?.delete(`${protocol}:${id}`);
                }
              }
              coreCounters.delete(id);
            }
          }
          onChange();
          if (connectionAction === CONNECTION_ACTION.DELETE) return { deleted: true };
          return { connection: publicConnection(row), ...(token ? { subscriptionUrl: subscriptionUrl(token) } : {}) };
        } catch (error) {
          const { status } = error as { status?: unknown };
          if (changesAuthorization && (!lodash.isNumber(status) || !lodash.isInteger(status) || status >= 500)) {
            revokeAuthorization(id);
          }
          throw error;
        } finally {
          if (changesAuthorization) blocked.delete(id);
        }
      });
    },
    authorize(path: string, transport: string = TRANSPORT.WS): AuthorizedTunnel | null {
      const parsed = parseTunnelPath(path);
      if (!parsed) return null;
      if (!authorizationReady || stopping)
        throw createError(503, 'Tunnel authorization is unavailable; awaiting synchronization');
      const authorization = authorizations.get(parsed.credential);
      if (!authorization || blocked.has(authorization.id)) return null;
      if (
        transport === TRANSPORT.GRPC &&
        grpcCredentials.get(`${parsed.protocol}:${authorization.id}`) !== parsed.credential
      ) {
        throw createError(503, 'gRPC is awaiting synchronization; use an existing WebSocket profile');
      }
      const credentials = transportCredentials.get(transport as ExtraTransport);
      if (credentials && credentials.get(`${parsed.protocol}:${authorization.id}`) !== parsed.credential) {
        throw createError(
          503,
          `${extraTransports[transport as ExtraTransport].label} is awaiting synchronization; use an existing WebSocket profile`,
        );
      }
      if (parsed.protocol === PROTOCOL.SHADOWSOCKS) {
        const upstreamPort = api.shadowsocksPort(authorization.id, transport);
        if (upstreamPort === undefined) throw createError(503, 'Shadowsocks is awaiting synchronization');
        return { ...authorization, protocol: parsed.protocol, upstreamPort };
      }
      return { ...authorization, protocol: parsed.protocol };
    },
    async profiles(id: string) {
      return guarded(async () => {
        const row = await find(id);
        ensureAvailable(row);
        const configs = subscriptionClientConfigs(row, host, grpcHost, transportHosts);
        const profiles = subscriptionProfiles(row, host, '', grpcHost, transportHosts);
        return { links: lodash.map(profiles, ({ link }) => link), configs, profiles };
      });
    },
    async subscription(token: string, client = '') {
      return authorizedSubscription(token, (row) => subscriptionContent(row, host, client, grpcHost, transportHosts));
    },
    async subscriptionJson(token: string) {
      return authorizedSubscription(token, (row) =>
        createV2rayNgSubscriptionProfiles(subscriptionClientConfigs(row, host, grpcHost, transportHosts)),
      );
    },
    async subscriptionAccess(token: string, ip: string) {
      return guarded(async () => {
        const row = await findSubscription(token);
        return {
          maxConcurrentIps: row.maxConcurrentIps,
          ipLimitReached: isIpLimitReached(new Set(listIps(row.id)), ip, row.maxConcurrentIps),
        };
      });
    },
  };
}
