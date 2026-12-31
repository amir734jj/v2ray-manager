import { createHash, randomUUID } from 'node:crypto';
import createError from 'http-errors';
import lodash from 'lodash';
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
} from './generator.ts';
import { BACKGROUND_WORKER_MESSAGE, publicConnection } from '../database';
import { isIpLimitReached, parseTunnelPath } from '../proxy';
import { createDestinationMonitor } from './destinations.ts';
import { recordV2rayStats } from './status.ts';

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

function destinationCursor(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > 768 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw createError(400, 'Invalid destination cursor');
  }
  let tuple;
  try {
    tuple = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw createError(400, 'Invalid destination cursor');
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 3 ||
    !Number.isSafeInteger(tuple[0]) ||
    tuple[0] < 0 ||
    typeof tuple[1] !== 'string' ||
    !uuidPattern.test(tuple[1]) ||
    typeof tuple[2] !== 'string' ||
    !tuple[2].length ||
    tuple[2].length > 253
  ) {
    throw createError(400, 'Invalid destination cursor');
  }
  return { lastSeen: tuple[0], connectionId: tuple[1], domain: tuple[2] };
}

function subscriptionName(name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 128) {
    throw createError(400, 'Subscription name must contain 1-128 characters');
  }
  return name.trim();
}

function validateIpLimit(value) {
  if (!Number.isInteger(value) || value < 0 || value > 2147483647) {
    throw createError(400, 'Concurrent IP limit must be a whole number from 0 to 2147483647; use 0 for unlimited');
  }
  return value;
}

function subscriptionConfig(connection) {
  return {
    inbounds: lodash.map(protocols, (protocol) => ({
      protocol,
      tag: `${protocol}-${connection.id.slice(0, 8)}`,
      settings:
        protocol === 'shadowsocks'
          ? { method: shadowsocksMethod, password: connection.credential, network: 'tcp' }
          : {
              clients: [
                protocol === 'trojan' ? { password: connection.credential } : { id: connection.credential, alterId: 0 },
              ],
            },
      streamSettings: { network: 'ws', wsSettings: { path: `/${protocol}/${connection.credential}` } },
    })),
  };
}

const extraTransports = {
  httpupgrade: { label: 'HTTPUpgrade' },
  xhttp: { label: 'XHTTP' },
};

function extraTransportProfiles(connection, { httpupgrade, xhttp } = {}) {
  const profiles = httpupgrade
    ? Object.entries(createHttpUpgradeProfiles(connection, httpupgrade)).map(([protocol, profile]) => ({
        key: `${protocol}-httpupgrade`,
        ...profile,
      }))
    : [];
  if (xhttp) {
    for (const [key, profile] of Object.entries(createXhttpProfiles(connection, xhttp)))
      profiles.push({ key, ...profile });
  }
  return profiles;
}

function subscriptionProfiles(connection, host, client = '', grpcHost, transportHosts) {
  const urls = createConnectionUrls(subscriptionConfig(connection), host, { client });
  const profiles = lodash.sortBy(
    Object.entries(urls).map(([key, link]) => ({ key, link })),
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

function subscriptionClientConfigs(connection, host, grpcHost, transportHosts) {
  const configs = createClientConfigs(subscriptionConfig(connection), host);
  if (grpcHost) {
    for (const [protocol, profile] of Object.entries(createGrpcProfiles(connection, grpcHost))) {
      configs[`${protocol}-grpc`] = profile.config;
    }
  }
  for (const { key, config } of extraTransportProfiles(connection, transportHosts)) configs[key] = config;
  return configs;
}

export function subscriptionContent(connection, host, client = '', grpcHost, transportHosts) {
  return Buffer.from(
    `${lodash.map(subscriptionProfiles(connection, host, client, grpcHost, transportHosts), 'link').join('\n')}\n`,
  ).toString('base64');
}

export function createConnectionService({
  connections,
  api,
  host,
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
}) {
  validateHost(host);
  if (grpcHost) validateHost(grpcHost);
  const transportHosts = lodash.pickBy({ httpupgrade: httpUpgradeHost, xhttp: xhttpHost });
  for (const transportHost of Object.values(transportHosts)) validateHost(transportHost);
  const enabledTransports = Object.keys(transportHosts);
  const transportCredentials = new Map(enabledTransports.map((transport) => [transport, new Map()]));
  const transportErrors = new Map(enabledTransports.map((transport) => [transport, new Set()]));
  const transportShadowsocksPrepared = new Set();
  let queue = Promise.resolve();
  let stopping = false;
  let timer;
  let statsTimer;
  let activityTimer;
  let destinationTimer;
  let pendingStats = null;
  let pendingActivity = null;
  let pendingDestinations = null;
  let statsQueue = Promise.resolve();
  let reconciliationError = null;
  let activityError = null;
  let coreStats = {
    status: 'loading',
    sampledAt: null,
    uptimeSeconds: null,
    error: null,
  };
  let collectionFailed = false;
  let overflowError = null;
  let coreCounters = new Map();
  const blocked = new Set();
  const appliedCredentials = new Map();
  const grpcCredentials = new Map();
  const grpcErrors = new Set();
  const authorizations = new Map();
  const authorizationCredentials = new Map();
  let authorizationReady = false;
  let shadowsocksPrepared = false;
  let grpcShadowsocksPrepared = false;
  let listingCache = null;
  let pendingListing = null;
  let listingVersion = 0;
  const destinationMonitor = createDestinationMonitor({
    api,
    store: destinations,
    listIds: async () => lodash.map(await listRows(), 'id'),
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

  async function databaseListing() {
    if (listingCache && listingCache.expiresAt > Date.now()) return listingCache.value;
    if (pendingListing?.version === listingVersion) return pendingListing.promise;
    const request = { version: listingVersion };
    request.promise = (async () => {
      const rows = await listRows();
      const recentDestinations = await destinations.listMany(lodash.map(rows, 'id'));
      const destinationSummaries = await destinationSummary.summarize(
        recentDestinations,
        destinations.getRetentionHours(),
      );
      const value = { rows, recentDestinations, destinationSummaries };
      if (request.version === listingVersion) listingCache = { value, expiresAt: Date.now() + 5000 };
      return value;
    })();
    pendingListing = request;
    try {
      return await request.promise;
    } finally {
      if (pendingListing === request) pendingListing = null;
    }
  }

  function revokeAuthorization(id) {
    const credential = authorizationCredentials.get(id);
    if (credential !== undefined) authorizations.delete(credential);
    authorizationCredentials.delete(id);
  }

  function cacheAuthorization(row) {
    revokeAuthorization(row.id);
    if (stopping || !row.enabled || row.syncStatus !== 'applied') return;
    authorizations.set(row.credential, { id: row.id, name: row.name, maxConcurrentIps: row.maxConcurrentIps });
    authorizationCredentials.set(row.id, row.credential);
  }

  function clearAuthorizations() {
    authorizationReady = false;
    authorizations.clear();
    authorizationCredentials.clear();
  }

  async function guarded(operation) {
    try {
      return await operation();
    } catch (error) {
      if (Number.isInteger(error.status)) throw error;
      logger.error(
        { errorName: error.name, errorCode: error.original?.code ?? error.code },
        'Tunnel management operation failed',
      );
      throw createError(503, 'Tunnel management failed; check gateway logs. Changes may have been saved.');
    }
  }

  function exclusive(operation) {
    const result = queue.then(() => guarded(operation));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function statsOperation(operation) {
    const result = statsQueue.then(operation);
    statsQueue = result.catch(() => {});
    return result;
  }

  function subscriptionUrl(token) {
    return `https://${host}/subscriptions/${token}`;
  }

  async function find(id) {
    if (!uuidPattern.test(id)) throw createError(400, 'Invalid connection ID');
    const row = await connections.findById(id);
    if (!row) {
      revokeAuthorization(id);
      disconnect(id, 'subscription_not_found');
      throw createError(404, 'Connection not found');
    }
    return row;
  }

  function ensureAvailable(row) {
    if (!row.enabled) throw createError(403, 'This connection is paused');
    if (row.syncStatus !== 'applied' || blocked.has(row.id))
      throw createError(503, 'This connection is awaiting synchronization');
  }

  async function findSubscription(token) {
    if (!uuidPattern.test(token) && !/^[a-f0-9]{64}$/.test(token)) throw createError(404, 'Subscription not found');
    const row = await connections.findBySubscriptionTokenHash(tokenHash(token));
    if (!row) throw createError(404, 'Subscription not found');
    ensureAvailable(row);
    return row;
  }

  function authorizedSubscription(token, createResponse) {
    return guarded(async () => createResponse(await findSubscription(token)));
  }

  async function apply(row) {
    try {
      if (appliedCredentials.get(row.id) !== row.credential || !row.enabled) {
        for (const protocol of protocols) await api.remove(protocol, row);
      }
      if (row.enabled) {
        for (const protocol of protocols) await api.add(protocol, row);
      }
      appliedCredentials.set(row.id, row.credential);
      if (row.syncStatus !== 'applied' || row.syncError) {
        await connections.update(row, { syncStatus: 'applied', syncError: null });
        onChange();
      }
      cacheAuthorization(row);
    } catch (error) {
      const message = 'Live V2Ray update failed; access is blocked until synchronization succeeds.';
      revokeAuthorization(row.id);
      disconnect(row.id, 'subscription_sync_failed');
      logger.error(
        {
          connectionId: row.id,
          errorName: error.name,
          errorCode: error.original?.code ?? error.code,
        },
        'Tunnel credential synchronization failed',
      );
      await connections.update(row, { syncStatus: 'error', syncError: message });
      onChange();
      throw createError(503, message);
    }
    if (grpcHost) {
      for (const protocol of protocols) {
        const key = `${protocol}:${row.id}`;
        try {
          if (protocol === 'shadowsocks' && !grpcShadowsocksPrepared) {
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
          disconnect(row.id, 'grpc_sync_failed', 'grpc', protocol);
          logger.error(
            {
              connectionId: row.id,
              protocol,
              errorName: error.name,
              errorCode: error.original?.code ?? error.code,
            },
            'gRPC credential synchronization failed; WebSocket access is unaffected',
          );
          onChange();
        }
      }
    }
    for (const transport of enabledTransports) {
      const credentials = transportCredentials.get(transport);
      const errors = transportErrors.get(transport);
      const { label } = extraTransports[transport];
      for (const protocol of protocols) {
        const key = `${protocol}:${row.id}`;
        try {
          if (protocol === 'shadowsocks' && !transportShadowsocksPrepared.has(transport)) {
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
          disconnect(row.id, `${transport}_sync_failed`, transport, protocol);
          logger.error(
            {
              connectionId: row.id,
              protocol,
              transport,
              errorName: error.name,
              errorCode: error.original?.code ?? error.code,
            },
            `${label} credential synchronization failed; WebSocket access is unaffected`,
          );
          onChange();
        }
      }
    }
  }

  async function reconcile() {
    const rows = await connections.all();
    if (!Array.isArray(rows)) throw new TypeError('Invalid subscription reconciliation rows');
    const desired = new Map(lodash.map(rows, (row) => [row.id, row]));
    for (const key of new Set([...grpcCredentials.keys(), ...grpcErrors])) {
      if (!desired.has(key.split(':')[1])) {
        grpcCredentials.delete(key);
        grpcErrors.delete(key);
      }
    }
    for (const transport of enabledTransports) {
      const credentials = transportCredentials.get(transport);
      const errors = transportErrors.get(transport);
      for (const key of new Set([...credentials.keys(), ...errors])) {
        if (!desired.has(key.split(':')[1])) {
          credentials.delete(key);
          errors.delete(key);
        }
      }
    }
    if (!shadowsocksPrepared) {
      // Clear old listeners before reallocating ports after a gateway-only restart.
      for (const row of rows) await api.remove('shadowsocks', row);
      shadowsocksPrepared = true;
    }
    if (grpcHost && !grpcShadowsocksPrepared) {
      try {
        for (const row of rows) await api.removeGrpc('shadowsocks', row);
        grpcShadowsocksPrepared = true;
      } catch (error) {
        logger.error({ errorCode: error.code }, 'gRPC Shadowsocks cleanup failed; WebSocket access is unaffected');
      }
    }
    for (const transport of enabledTransports) {
      if (!transportShadowsocksPrepared.has(transport)) {
        try {
          for (const row of rows) await api.removeTransport(transport, 'shadowsocks', row);
          transportShadowsocksPrepared.add(transport);
        } catch (error) {
          logger.error(
            { errorCode: error.code, transport },
            `${extraTransports[transport].label} Shadowsocks cleanup failed; WebSocket access is unaffected`,
          );
        }
      }
    }
    const probe = rows.find((row) => row.enabled && appliedCredentials.get(row.id) === row.credential);
    if (probe) await api.probe(probe);
    for (const [id, credential] of [...authorizationCredentials]) {
      const row = desired.get(id);
      if (!row || row.credential !== credential || !row.enabled || row.syncStatus !== 'applied') {
        revokeAuthorization(id);
        disconnect(id, 'subscription_state_changed');
      } else {
        cacheAuthorization(row);
      }
    }
    let failed = false;
    for (const row of rows) {
      try {
        await apply(row);
      } catch (error) {
        if (error.status !== 503) throw error;
        failed = true;
      }
    }
    authorizationReady = !stopping;
    reconciliationError = failed
      ? 'Some tunnel credentials could not be synchronized; affected connections are blocked.'
      : null;
    onChange();
  }

  async function scheduleReconciliation() {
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

  async function listRows() {
    const rows = await connections.list();
    if (!Array.isArray(rows)) throw new TypeError('Invalid subscription list rows');
    return rows;
  }

  function applyStats(saved) {
    if (coreStats.sampledAt && saved.sampledAt && Date.parse(saved.sampledAt) < Date.parse(coreStats.sampledAt)) return;
    coreCounters = saved.counters;
    coreStats = {
      status: collectionFailed || overflowError ? 'error' : 'ready',
      sampledAt: saved.sampledAt,
      uptimeSeconds: saved.uptimeSeconds,
      error: overflowError ?? (collectionFailed ? coreStats.error : null),
    };
    onChange();
  }

  function statsFailed(error, collection = false, overflow = false) {
    if (collection) collectionFailed = true;
    if (overflow)
      overflowError =
        'Traffic history writer queue overflowed; older samples were dropped and traffic history may be incomplete.';
    coreStats = {
      ...coreStats,
      status: 'error',
      error:
        overflowError ??
        'Traffic totals could not be collected or saved; displayed totals may be stale. Check gateway logs, the embedded metrics store, and the V2Ray StatsService.',
    };
    logger.warn({ err: error }, 'V2Ray traffic collection or persistence failed');
    onChange();
  }

  async function collectStats(resetId) {
    try {
      const sample = await api.stats();
      recordV2rayStats(sample);
      const counters = new Map();
      for (const counter of sample.counters) {
        const match = /^user>>>connection-([a-f0-9-]+)>>>traffic>>>(uplink|downlink)$/.exec(counter.name);
        if (match && uuidPattern.test(match[1])) {
          const value = BigInt(counter.value);
          if (value < 0n) throw new RangeError('V2Ray returned a negative user traffic counter');
          const current = counters.get(match[1]) ?? {};
          current[match[2] === 'uplink' ? 'uploadBytes' : 'downloadBytes'] = value.toString();
          counters.set(match[1], current);
        }
      }
      const rows = await listRows();
      const ids = lodash.map(rows, 'id');
      collectionFailed = false;
      if (resetId === undefined) trafficUsage.enqueue(sample, counters, ids);
      else applyStats(await trafficUsage.record(sample, counters, ids, resetId));
    } catch (error) {
      statsFailed(error, true);
      return false;
    }
    return true;
  }

  async function collectActivity() {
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

  async function scheduleStats() {
    if (stopping) return;
    pendingStats = statsOperation(() => collectStats());
    try {
      await pendingStats;
    } finally {
      pendingStats = null;
      if (!stopping) {
        statsTimer = setTimeout(scheduleStats, 5000);
        statsTimer.unref();
      }
    }
  }

  async function scheduleActivity() {
    if (stopping) return;
    pendingActivity = collectActivity();
    try {
      await pendingActivity;
    } finally {
      pendingActivity = null;
      if (!stopping) {
        activityTimer = setTimeout(scheduleActivity, 5000);
        activityTimer.unref();
      }
    }
  }

  async function scheduleDestinations() {
    if (stopping) return;
    pendingDestinations = destinationMonitor.flush();
    try {
      await pendingDestinations;
    } finally {
      pendingDestinations = null;
      if (!stopping) {
        destinationTimer = setTimeout(scheduleDestinations, 5000);
        destinationTimer.unref();
      }
    }
  }

  return {
    async start() {
      const saved = trafficUsage.snapshot();
      coreCounters = saved.counters;
      coreStats = { ...coreStats, sampledAt: saved.sampledAt, uptimeSeconds: saved.uptimeSeconds };
      destinationMonitor.start();
      await Promise.all([scheduleReconciliation(), scheduleStats(), scheduleActivity(), scheduleDestinations()]);
    },
    async close() {
      stopping = true;
      clearAuthorizations();
      clearTimeout(timer);
      clearTimeout(statsTimer);
      clearTimeout(activityTimer);
      clearTimeout(destinationTimer);
      destinationMonitor.stop();
      await Promise.all([queue, statsQueue, pendingActivity, pendingDestinations]);
      await destinationMonitor.flush();
      await collectActivity();
      await destinationSummary.close();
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
            lodash
              .compact([
                reconciliationError,
                activityError,
                grpcErrors.size
                  ? 'Some gRPC credentials could not be synchronized; WebSocket access is unaffected. Check gateway logs.'
                  : null,
                ...enabledTransports.map((transport) =>
                  transportErrors.get(transport).size
                    ? `Some ${extraTransports[transport].label} credentials could not be synchronized; WebSocket access is unaffected. Check gateway logs.`
                    : null,
                ),
              ])
              .join(' ') || null,
          coreStats: { ...coreStats },
          destinationStats: destinationMonitor.status(),
          destinationRetentionHours: destinations.getRetentionHours(),
        };
      });
    },
    async searchDestinations({ q = '', cursor } = {}) {
      if (typeof q !== 'string' || q.length > 253) {
        throw createError(400, 'Destination search must contain at most 253 characters');
      }
      const after = destinationCursor(cursor);
      const query = q.trim().toLowerCase();
      return guarded(async () => {
        const subscriptions = await listRows();
        const names = new Map(lodash.map(subscriptions, (row) => [row.id, row.name]));
        const ids = lodash.map(subscriptions, 'id');
        const recentDestinations = await destinations.listMany(ids);
        const summaries = await destinationSummary.summarize(recentDestinations, destinations.getRetentionHours());
        const result = await destinations.search({
          ids,
          matchingIds: lodash.map(
            lodash.filter(subscriptions, (row) => row.name.toLowerCase().includes(query)),
            'id',
          ),
          query,
          after,
        });
        const last = lodash.last(result.rows);
        return {
          destinations: lodash.map(result.rows, (row) => ({
            subscriptionId: row.connectionId,
            subscriptionName: names.get(row.connectionId),
            domain: row.domain,
            lastSeen: new Date(Number(row.lastSeen)).toISOString(),
          })),
          nextCursor: result.hasMore
            ? Buffer.from(JSON.stringify([Number(last.lastSeen), last.connectionId, last.domain])).toString('base64url')
            : null,
          destinationSummaries: lodash.map([...summaries], ([subscriptionId, summary]) => ({
            subscriptionId,
            subscriptionName: names.get(subscriptionId),
            ...summary,
          })),
          destinationStats: destinationMonitor.status(),
          destinationRetentionHours: destinations.getRetentionHours(),
        };
      });
    },
    async trafficHistory(id, range) {
      return guarded(async () => {
        if (id !== undefined) {
          await find(id);
          return { ...(await trafficUsage.history([id], range)), coreStats: { ...coreStats } };
        }
        const rows = await listRows();
        const names = new Map(lodash.map(rows, (row) => [row.id, row.name]));
        const history = await trafficUsage.history(lodash.map(rows, 'id'), range, { breakdown: true });
        return {
          ...history,
          subscriptions: lodash.map(history.subscriptions, (item) => ({ ...item, name: names.get(item.id) })),
          coreStats: { ...coreStats },
        };
      });
    },
    setDestinationRetention(hours) {
      return exclusive(async () => {
        await destinations.setRetentionHours(hours);
        onChange();
        return { destinationRetentionHours: destinations.getRetentionHours() };
      });
    },
    create(name, maxConcurrentIps = 0) {
      return exclusive(async () => {
        const normalizedName = subscriptionName(name);
        validateIpLimit(maxConcurrentIps);
        const token = randomUUID();
        const row = await connections.create({
          id: randomUUID(),
          name: normalizedName,
          credential: randomUUID(),
          subscriptionTokenHash: tokenHash(token),
          subscriptionToken: token,
          enabled: true,
          syncStatus: 'pending',
          maxConcurrentIps,
        });
        onChange();
        await apply(row);
        return { connection: publicConnection(row), subscriptionUrl: subscriptionUrl(token) };
      });
    },
    change(id, action, body) {
      return exclusive(async () => {
        if (!['pause', 'resume', 'reset', 'subscription', 'delete', 'limits', 'rename', 'reset-stats'].includes(action))
          throw createError(400, 'Unknown connection action');
        const changesAuthorization = ['pause', 'resume', 'reset', 'delete', 'limits'].includes(action);
        if (changesAuthorization) blocked.add(id);
        try {
          const row = await find(id);
          const token = ['reset', 'subscription'].includes(action) ? randomUUID() : null;
          if (action === 'reset-stats') {
            if (!(await statsOperation(() => collectStats(id)))) {
              throw createError(
                503,
                'Traffic totals could not be reset; check gateway logs and retry. Previously saved totals are unchanged.',
              );
            }
          } else if (action === 'rename') {
            await connections.update(row, { name: subscriptionName(body?.name) });
            cacheAuthorization(row);
          } else if (action === 'limits') {
            const maxConcurrentIps = validateIpLimit(body?.maxConcurrentIps);
            revokeAuthorization(id);
            await connections.update(row, { maxConcurrentIps });
            cacheAuthorization(row);
          } else if (action === 'subscription') {
            await connections.update(row, { subscriptionTokenHash: tokenHash(token), subscriptionToken: token });
          } else {
            revokeAuthorization(id);
            await connections.update(row, {
              ...(action === 'reset'
                ? {
                    credential: randomUUID(),
                    subscriptionTokenHash: tokenHash(token),
                    subscriptionToken: token,
                  }
                : { enabled: action === 'resume' }),
              syncStatus: 'pending',
              syncError: null,
            });
            if (action !== 'resume') disconnect(id, `subscription_${action}`);
            onChange();
            await apply(row);
            if (action === 'delete') {
              await connections.remove(row);
              await statsQueue;
              await trafficUsage.remove(id);
              await subscriptionActivity.remove(id);
              await destinationMonitor.remove(id);
              api.forget(id);
              appliedCredentials.delete(id);
              for (const protocol of protocols) {
                grpcCredentials.delete(`${protocol}:${id}`);
                grpcErrors.delete(`${protocol}:${id}`);
                for (const transport of enabledTransports) {
                  transportCredentials.get(transport).delete(`${protocol}:${id}`);
                  transportErrors.get(transport).delete(`${protocol}:${id}`);
                }
              }
              coreCounters.delete(id);
            }
          }
          onChange();
          if (action === 'delete') return { deleted: true };
          return { connection: publicConnection(row), ...(token ? { subscriptionUrl: subscriptionUrl(token) } : {}) };
        } catch (error) {
          if (changesAuthorization && (!Number.isInteger(error.status) || error.status >= 500)) revokeAuthorization(id);
          throw error;
        } finally {
          if (changesAuthorization) blocked.delete(id);
        }
      });
    },
    authorize(path, transport = 'ws') {
      const parsed = parseTunnelPath(path);
      if (!parsed) return null;
      if (!authorizationReady || stopping)
        throw createError(503, 'Tunnel authorization is unavailable; awaiting synchronization');
      const authorization = authorizations.get(parsed.credential);
      if (!authorization || blocked.has(authorization.id)) return null;
      if (transport === 'grpc' && grpcCredentials.get(`${parsed.protocol}:${authorization.id}`) !== parsed.credential) {
        throw createError(503, 'gRPC is awaiting synchronization; use an existing WebSocket profile');
      }
      if (
        transportCredentials.has(transport) &&
        transportCredentials.get(transport).get(`${parsed.protocol}:${authorization.id}`) !== parsed.credential
      ) {
        throw createError(
          503,
          `${extraTransports[transport].label} is awaiting synchronization; use an existing WebSocket profile`,
        );
      }
      if (parsed.protocol === 'shadowsocks') {
        const upstreamPort = api.shadowsocksPort(authorization.id, transport);
        if (upstreamPort === undefined) throw createError(503, 'Shadowsocks is awaiting synchronization');
        return { ...authorization, protocol: parsed.protocol, upstreamPort };
      }
      return { ...authorization, protocol: parsed.protocol };
    },
    async profiles(id) {
      return guarded(async () => {
        const row = await find(id);
        ensureAvailable(row);
        const configs = subscriptionClientConfigs(row, host, grpcHost, transportHosts);
        const profiles = subscriptionProfiles(row, host, '', grpcHost, transportHosts);
        return { links: lodash.map(profiles, 'link'), configs, profiles };
      });
    },
    async subscription(token, client = '') {
      return authorizedSubscription(token, (row) => subscriptionContent(row, host, client, grpcHost, transportHosts));
    },
    async subscriptionJson(token) {
      return authorizedSubscription(token, (row) =>
        createV2rayNgSubscriptionProfiles(subscriptionClientConfigs(row, host, grpcHost, transportHosts)),
      );
    },
    async subscriptionAccess(token, ip) {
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
