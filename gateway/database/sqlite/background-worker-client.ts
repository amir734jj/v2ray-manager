import { Worker } from 'node:worker_threads';
import * as Comlink from 'comlink';
import nodeEndpoint from 'comlink/dist/esm/node-adapter.mjs';
import { BACKGROUND_WORKER_MESSAGE as MESSAGE } from './background-worker-messages.ts';
import type {
  ActivityEntry,
  BackgroundWorkerApi,
  BackgroundWorkerEvent,
  InitialState,
  SerializedError,
  TrafficSnapshot,
  WorkerResult,
} from './background-worker-api.ts';

type RemoteApi = Comlink.Remote<BackgroundWorkerApi>;
type BackgroundWorkerClientEvent =
  | { type: 'sample'; result: TrafficSnapshot; sampledAt: string }
  | { type: 'failure'; error: Error; overflow?: boolean };
type WorkerContext = { remote: RemoteApi; failure: Promise<never> };

function restoreError(details: SerializedError) {
  const error = new Error(details.message);
  Object.assign(error, details);
  return error;
}

function unwrap<T>(result: WorkerResult<T>): T {
  if (result?.ok) return result.value;
  throw restoreError(result?.error ?? { message: 'Background worker request failed' });
}

export async function createBackgroundWorker(path) {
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
    let rejectFailure;
    const failure = new Promise<never>((_, reject) => {
      rejectFailure = reject;
    });
    failure.catch(() => {});
    const context: WorkerContext = { remote: Comlink.wrap<BackgroundWorkerApi>(nodeEndpoint(instance)), failure };
    active = context;
    const fail = (error: Error) => {
      if (worker !== instance) return;
      rejectFailure(error);
      failed(instance, error);
    };
    instance.on('error', fail);
    instance.on('exit', (code) => fail(new Error(`Background worker exited with code ${code}`)));
    ready = (async () => {
      try {
        const initial = await Promise.race([context.remote.init(), failure]);
        applyInitial(unwrap(initial));
        await Promise.race([context.remote.subscribe(Comlink.proxy(handleEvent)), failure]);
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
    const result = await Promise.race([call(context.remote), context.failure]);
    return unwrap(result);
  }

  await start();
  return {
    trafficUsage: {
      snapshot: () => state,
      subscribe(callback) {
        listener = callback;
        return () => {
          if (listener === callback) listener = () => {};
        };
      },
      enqueue(sample, counters, ids) {
        if (closed) throw new Error('Background worker is closed');
        const pairs = [...counters];
        void start()
          .then((context) => Promise.race([context.remote.enqueue(sample, pairs, ids), context.failure]))
          .catch((error) => notify({ type: MESSAGE.FAILURE, error }));
      },
      async record(sample, counters, ids, resetId) {
        state = await invoke((remote) => remote.record(sample, [...counters], ids, resetId));
        return state;
      },
      async remove(id) {
        state = await invoke((remote) => remote.removeTraffic(id));
        return state;
      },
      history(ids, range, options) {
        return invoke((remote) => remote.history(ids, range, options));
      },
    },
    subscriptionActivity: {
      snapshot: (id) => activity.get(id),
      async record(observations) {
        activity = new Map(await invoke((remote) => remote.recordActivity(observations)));
      },
      async remove(id) {
        activity = new Map(await invoke((remote) => remote.removeActivity(id)));
      },
    },
    destinations: {
      getRetentionHours: () => retentionHours,
      async setRetentionHours(hours) {
        retentionHours = await invoke((remote) => remote.setDestinationsRetention(hours));
      },
      listMany(ids) {
        return invoke((remote) => remote.listDestinations(ids));
      },
      record(observations, ids) {
        return invoke((remote) => remote.recordDestinations(observations, ids));
      },
      search(options) {
        return invoke((remote) => remote.searchDestinations(options));
      },
      remove(id) {
        return invoke((remote) => remote.removeDestinations(id));
      },
    },
    async classify(groups, hours) {
      return new Map(Object.entries(await invoke((remote) => remote.summarize(groups, hours))));
    },
    formatConnectionSnapshot: (snapshot) => invoke((remote) => remote.formatConnectionSnapshot(snapshot)),
    recordResourceSample: (sample) => invoke((remote) => remote.recordResourceSample(sample)),
    readResourceHistory: (range) => invoke((remote) => remote.readResourceHistory(range)),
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
        unwrap(await Promise.race([context.remote.close(), context.failure]));
      } finally {
        await instance.terminate();
      }
    },
  };
}
