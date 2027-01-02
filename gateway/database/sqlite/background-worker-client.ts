import { Worker } from 'node:worker_threads';
import lodash from 'lodash';
import * as Comlink from 'comlink';
import nodeEndpoint from 'comlink/dist/esm/node-adapter.mjs';
import { BACKGROUND_WORKER_MESSAGE as MESSAGE } from './index.ts';
import type {
  ActivityEntry,
  ActivityObservation,
  BackgroundWorkerApi,
  BackgroundWorkerEvent,
  ConnectionSnapshotPayload,
  DestinationListEntry,
  DestinationObservation,
  DestinationSearchOptions,
  DestinationSearchResult,
  InitialState,
  ResourceHistoryResult,
  ResourceSample,
  SerializedError,
  TrafficCounterEntries,
  TrafficCounterValue,
  TrafficHistoryResult,
  TrafficSample,
  TrafficSnapshot,
  WorkerResult,
} from './index.ts';

type RemoteApi = Comlink.Remote<BackgroundWorkerApi>;
type BackgroundWorkerClientEvent =
  | { type: 'sample'; result: TrafficSnapshot; sampledAt: string }
  | { type: 'failure'; error: Error; overflow?: boolean };
type WorkerContext = {
  remote: RemoteApi;
  pending: Set<(error: Error) => void>;
  failure: Error | null;
};

function restoreError(details: SerializedError) {
  const error = new Error(details.message);
  Object.assign(error, details);
  return error;
}

function unwrap<T>(result: WorkerResult<T>): T {
  if (result?.ok) return result.value;
  throw restoreError(result?.error ?? { message: 'Background worker request failed' });
}

async function request<T>(context: WorkerContext, call: (remote: RemoteApi) => Promise<T>): Promise<T> {
  if (context.failure) throw context.failure;
  let rejectRequest: ((error: Error) => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      rejectRequest = reject;
      context.pending.add(reject);
      call(context.remote).then(resolve, reject);
    });
  } finally {
    if (rejectRequest) context.pending.delete(rejectRequest);
  }
}

export async function createBackgroundWorker(path: string) {
  let worker: Worker | null = null;
  let ready: Promise<WorkerContext> | null = null;
  let active: WorkerContext | null = null;
  let closed = false;
  let listener: (event: BackgroundWorkerClientEvent) => void = () => {};
  let state: TrafficSnapshot = { sampledAt: null, uptimeSeconds: null, counters: new Map() };
  let activity = new Map<string, ActivityEntry>();
  let retentionHours = 24;

  function notify(event: BackgroundWorkerClientEvent) {
    listener(event);
  }

  function applyInitial(result: InitialState) {
    state = result.trafficUsage;
    activity = new Map(result.activity);
    retentionHours = result.destinationsRetentionHours;
  }

  function handleEvent(event: BackgroundWorkerEvent) {
    if (event.type === MESSAGE.SAMPLE) {
      state = event.result;
      notify(event);
      return;
    }
    notify({
      type: MESSAGE.FAILURE,
      error: restoreError(event.error),
      ...(event.overflow === undefined ? {} : { overflow: event.overflow }),
    });
  }

  function failed(instance: Worker, error: Error) {
    if (worker !== instance) return;
    worker = null;
    ready = null;
    active = null;
    if (!closed) notify({ type: MESSAGE.FAILURE, error });
  }

  function start(): Promise<WorkerContext> {
    if (ready) return ready;
    const instance = new Worker(new URL('./background-worker.ts', import.meta.url), { workerData: { path } });
    worker = instance;
    const context: WorkerContext = {
      remote: Comlink.wrap<BackgroundWorkerApi>(nodeEndpoint(instance)),
      pending: new Set(),
      failure: null,
    };
    active = context;
    const fail = (reason: unknown) => {
      if (context.failure) return;
      const error = lodash.isError(reason) ? reason : new Error(String(reason));
      context.failure = error;
      for (const reject of context.pending) reject(error);
      context.pending.clear();
      failed(instance, error);
    };
    instance.on('error', fail);
    instance.on('exit', (code) => fail(new Error(`Background worker exited with code ${code}`)));
    ready = (async () => {
      try {
        const initial = await request(context, (remote) => remote.init());
        applyInitial(unwrap(initial));
        await request(context, (remote) => remote.subscribe(Comlink.proxy(handleEvent)));
        return context;
      } catch (error) {
        fail(error);
        instance.terminate().catch(() => {});
        throw error;
      }
    })();
    return ready;
  }

  async function invoke<T>(call: (remote: RemoteApi) => Promise<WorkerResult<T>>): Promise<T> {
    if (closed) throw new Error('Background worker is closed');
    const context = await start();
    const result = await request(context, call);
    return unwrap(result);
  }

  await start();
  return {
    trafficUsage: {
      snapshot: (): TrafficSnapshot => state,
      subscribe(callback: (event: BackgroundWorkerClientEvent) => void) {
        listener = callback;
        return () => {
          if (listener === callback) listener = () => {};
        };
      },
      enqueue(sample: TrafficSample, counters: Iterable<[string, TrafficCounterValue]>, ids: string[]) {
        if (closed) throw new Error('Background worker is closed');
        const pairs: TrafficCounterEntries = [...counters];
        void start()
          .then((context) => request(context, (remote) => remote.enqueue(sample, pairs, ids)))
          .catch((error) => notify({ type: MESSAGE.FAILURE, error }));
      },
      async record(
        sample: TrafficSample,
        counters: Iterable<[string, TrafficCounterValue]>,
        ids: string[],
        resetId?: string,
      ): Promise<TrafficSnapshot> {
        state = await invoke((remote) => remote.record(sample, [...counters], ids, resetId));
        return state;
      },
      async remove(id: string): Promise<TrafficSnapshot> {
        state = await invoke((remote) => remote.removeTraffic(id));
        return state;
      },
      history(
        ids: string[],
        range: string | undefined,
        options?: { breakdown?: boolean },
      ): Promise<TrafficHistoryResult> {
        return invoke((remote) => remote.history(ids, range, options));
      },
    },
    subscriptionActivity: {
      snapshot: (id: string): ActivityEntry | undefined => activity.get(id),
      async record(observations: ActivityObservation[]): Promise<void> {
        activity = new Map(await invoke((remote) => remote.recordActivity(observations)));
      },
      async remove(id: string): Promise<void> {
        activity = new Map(await invoke((remote) => remote.removeActivity(id)));
      },
    },
    destinations: {
      getRetentionHours: (): number => retentionHours,
      async setRetentionHours(hours: unknown): Promise<void> {
        retentionHours = await invoke((remote) => remote.setDestinationsRetention(hours as number));
      },
      listMany(ids: string[]): Promise<Map<string, DestinationListEntry[]>> {
        return invoke((remote) => remote.listDestinations(ids));
      },
      record(observations: DestinationObservation[], ids: string[]): Promise<void> {
        return invoke((remote) => remote.recordDestinations(observations, ids));
      },
      search(options: DestinationSearchOptions): Promise<DestinationSearchResult> {
        return invoke((remote) => remote.searchDestinations(options));
      },
      remove(id: string): Promise<void> {
        return invoke((remote) => remote.removeDestinations(id));
      },
    },
    formatConnectionSnapshot: (snapshot: ConnectionSnapshotPayload): Promise<string> =>
      invoke((remote) => remote.formatConnectionSnapshot(snapshot)),
    recordResourceSample: (sample: ResourceSample): Promise<void> =>
      invoke((remote) => remote.recordResourceSample(sample)),
    readResourceHistory: (range: string): Promise<ResourceHistoryResult> =>
      invoke((remote) => remote.readResourceHistory(range)),
    async close() {
      if (closed) return;
      closed = true;
      const context = active;
      const instance = worker;
      worker = null;
      ready = null;
      active = null;
      if (!instance || !context) return;
      try {
        unwrap(await request(context, (remote) => remote.close()));
      } finally {
        await instance.terminate();
      }
    },
  };
}
