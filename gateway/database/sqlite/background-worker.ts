import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { QueryTypes, Sequelize } from 'sequelize';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import * as Comlink from 'comlink';
import nodeEndpoint from 'comlink/dist/esm/node-adapter.mjs';
import {
  createTrafficUsage,
  trafficBucketStart,
  createSubscriptionActivity,
  createDestinations,
  createResourceSamples,
  BACKGROUND_WORKER_MESSAGE as EVENT,
} from './index.ts';

import { createDestinationClassifier, formatConnectionSnapshot } from '../../background';

import type {
  BackgroundWorkerApi,
  BackgroundWorkerEvent,
  InitialState,
  SerializedError,
  TrafficCounterEntries,
  TrafficSample,
  WorkerResult,
} from './index.ts';

type UsageStore = Awaited<ReturnType<typeof createTrafficUsage>>;
type ActivityStore = Awaited<ReturnType<typeof createSubscriptionActivity>>;
type DestinationsStore = Awaited<ReturnType<typeof createDestinations>>;
type ResourceSamplesStore = Awaited<ReturnType<typeof createResourceSamples>>;
type Classifier = Awaited<ReturnType<typeof createDestinationClassifier>>;

type PendingSample = { kind: 'sample'; sample: TrafficSample; counters: TrafficCounterEntries; ids: string[] };
type PendingRequest = {
  kind: 'request';
  operation: () => unknown;
  resolve: (result: WorkerResult<unknown>) => void;
};
type PendingItem = PendingSample | PendingRequest;

const MAX_PENDING = 60;
const database = new Sequelize({
  dialect: 'sqlite',
  storage: join((workerData as { path: string }).path, 'metrics.sqlite'),
  logging: false,
  retry: { match: [/SQLITE_BUSY/], max: 5 },
});
let usage: UsageStore;
let activity: ActivityStore;
let destinations: DestinationsStore;
let resourceSamples: ResourceSamplesStore;
let classifier: Classifier;
let initialized = false;
let eventCallback: ((event: BackgroundWorkerEvent) => void) | null = null;
let draining = false;
let closing = false;
let overflow = false;
const pending: PendingItem[] = [];

function failure(error: unknown): SerializedError {
  if (lodash.isError(error)) {
    const { status, code } = error as Error & { status?: number; code?: string };
    return { name: error.name, message: error.message, stack: error.stack, status, code };
  }
  return { message: lodash.isString(error) ? error : 'Background worker operation failed' };
}

function canCoalesce(previous: PendingSample, next: PendingSample): boolean {
  const nextIds = new Set(next.ids);
  if (
    DateTime.fromISO(next.sample.sampledAt) < DateTime.fromISO(previous.sample.sampledAt) ||
    trafficBucketStart(DateTime.fromISO(previous.sample.sampledAt).toMillis()) !==
      trafficBucketStart(DateTime.fromISO(next.sample.sampledAt).toMillis()) ||
    previous.sample.uptimeSeconds > next.sample.uptimeSeconds ||
    previous.sample.bootWindow.min > next.sample.bootWindow.max ||
    previous.sample.bootWindow.max < next.sample.bootWindow.min ||
    previous.ids.length !== next.ids.length ||
    lodash.some(previous.ids, (id) => !nextIds.has(id))
  )
    return false;
  const old = new Map(previous.counters);
  const current = new Map(next.counters);
  for (const [id, values] of old) {
    const latest = current.get(id);
    if (!latest) return false;
    for (const field of ['uploadBytes', 'downloadBytes'] as const) {
      if (values[field] !== undefined && (latest[field] === undefined || BigInt(latest[field]) < BigInt(values[field])))
        return false;
    }
  }
  return true;
}

function emit(event: BackgroundWorkerEvent) {
  if (!eventCallback) return;
  Promise.resolve(eventCallback(event)).catch(() => {});
}

async function reply<T>(operation: () => T | Promise<T>): Promise<WorkerResult<T>> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error: failure(error) };
  }
}

function enqueueRequest<T>(operation: () => T | Promise<T>): Promise<WorkerResult<T>> {
  return new Promise<WorkerResult<T>>((resolve) => {
    pending.push({
      kind: 'request',
      operation,
      resolve: resolve as unknown as (result: WorkerResult<unknown>) => void,
    });
    drain();
  });
}

function enqueueSample(item: PendingSample) {
  const previous = lodash.last(pending);
  if (previous?.kind === 'sample' && canCoalesce(previous, item)) {
    pending[pending.length - 1] = item;
    return;
  }
  const sampleCount = lodash.filter(pending, (entry) => entry.kind === 'sample').length;
  if (sampleCount >= MAX_PENDING) {
    const oldest = lodash.findIndex(pending, (entry) => entry.kind === 'sample');
    pending.splice(oldest, 1);
    if (!overflow) {
      overflow = true;
      emit({
        type: EVENT.FAILURE,
        overflow: true,
        error: failure(new Error('Traffic history writer queue is full; an older sample was dropped.')),
      });
    }
  } else if (overflow && sampleCount < MAX_PENDING / 2) {
    overflow = false;
  }
  pending.push(item);
  drain();
}

async function drain() {
  if (draining || closing) return;
  draining = true;
  try {
    while (pending.length) {
      const item = pending.shift();
      if (!item) break;
      if (item.kind === 'sample') {
        try {
          const result = await usage.record(item.sample, new Map(item.counters), item.ids);
          emit({ type: EVENT.SAMPLE, result, sampledAt: item.sample.sampledAt });
        } catch (error) {
          emit({ type: EVENT.FAILURE, error: failure(error) });
        }
      } else {
        try {
          item.resolve({ ok: true, value: await item.operation() });
        } catch (error) {
          item.resolve({ ok: false, error: failure(error) });
        }
      }
    }
  } finally {
    draining = false;
  }
}

async function initialize(): Promise<InitialState> {
  if (!initialized) {
    const [journal] = await database.query<{ journal_mode?: string }>('PRAGMA journal_mode=WAL', {
      type: QueryTypes.SELECT,
    });
    if (journal?.journal_mode !== 'wal') throw new Error('The metrics database could not enable SQLite WAL mode');
    resourceSamples = await createResourceSamples(database);
    usage = await createTrafficUsage(database);
    activity = await createSubscriptionActivity(database);
    destinations = await createDestinations(database);
    classifier = await createDestinationClassifier();
    initialized = true;
  }
  return {
    trafficUsage: usage.snapshot(),
    activity: activity.entries(),
    destinationsRetentionHours: destinations.getRetentionHours(),
  };
}

// Only read-only queries bypass the write queue; they run immediately like before.
const api: BackgroundWorkerApi = {
  init: () => reply(initialize),
  subscribe(callback) {
    eventCallback = callback;
  },
  enqueue(sample, counters, ids) {
    enqueueSample({
      kind: 'sample',
      sample,
      counters,
      ids,
    });
  },
  record: (sample, counters, ids, resetId) =>
    enqueueRequest(() => usage.record(sample, new Map(counters), ids, resetId)),
  removeTraffic: (id) => enqueueRequest(() => usage.remove(id)),
  history: (ids, range, options) => reply(() => usage.history(ids, range, options)),
  recordResourceSample: (sample) => enqueueRequest(() => resourceSamples.record(sample)),
  readResourceHistory: (range) => reply(() => resourceSamples.read(range)),
  recordActivity: (observations) =>
    enqueueRequest(async () => {
      await activity.record(observations);
      return activity.entries();
    }),
  removeActivity: (entryId) =>
    enqueueRequest(async () => {
      await activity.remove(entryId);
      return activity.entries();
    }),
  recordDestinations: (observations, ids) => enqueueRequest(() => destinations.record(observations, ids)),
  listDestinations: (ids) => reply(() => destinations.listMany(ids)),
  searchDestinations: (options) => reply(() => destinations.search(options)),
  removeDestinations: (subscriptionId) => enqueueRequest(() => destinations.remove(subscriptionId)),
  setDestinationsRetention: (hours) =>
    enqueueRequest(async () => {
      await destinations.setRetentionHours(hours);
      return destinations.getRetentionHours();
    }),
  summarize: (groups, retentionHours) => reply(() => classifier.summarize(groups, retentionHours)),
  formatConnectionSnapshot: (snapshot) => reply(() => formatConnectionSnapshot(snapshot)),
  close: () =>
    enqueueRequest(async () => {
      closing = true;
      await database.close();
    }),
};

if (!parentPort) throw new Error('Background worker requires a parent port');
Comlink.expose(api, nodeEndpoint(parentPort));
