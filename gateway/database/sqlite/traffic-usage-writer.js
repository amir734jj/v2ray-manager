import { Worker } from 'node:worker_threads';
import { TRAFFIC_WORKER_MESSAGE as MESSAGE } from './traffic-usage-messages.js';

function restoreError(details) {
  const error = new Error(details.message);
  Object.assign(error, details);
  return error;
}

export async function createTrafficUsageWriter(path) {
  let worker;
  let ready;
  let state = { sampledAt: null, uptimeSeconds: null, counters: new Map() };
  let nextId = 0;
  let closed = false;
  let listener = () => {};
  const requests = new Map();

  function notify(event) {
    listener(event);
  }

  function failed(instance, error) {
    if (worker !== instance) return;
    worker = null;
    ready = null;
    for (const { reject } of requests.values()) reject(error);
    requests.clear();
    if (!closed) notify({ type: MESSAGE.FAILURE, error });
  }

  function start() {
    if (ready) return ready;
    const instance = new Worker(new URL('./traffic-usage-worker.js', import.meta.url), { workerData: { path } });
    worker = instance;
    let resolveReady;
    let rejectReady;
    ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    instance.on('message', message => {
      if (worker !== instance) return;
      if (message.type === MESSAGE.READY) {
        if (message.error) {
          const error = restoreError(message.error);
          rejectReady(error);
          failed(instance, error);
        } else {
          state = message.result;
          resolveReady();
        }
      } else if (message.type === MESSAGE.RESULT) {
        const request = requests.get(message.id);
        if (!request) return;
        requests.delete(message.id);
        if (message.error) request.reject(restoreError(message.error));
        else request.resolve(message.result);
      } else if (message.type === MESSAGE.SAMPLE) {
        state = message.result;
        notify(message);
      } else if (message.type === MESSAGE.FAILURE) {
        notify({ type: MESSAGE.FAILURE, overflow: message.overflow, error: restoreError(message.error) });
      }
    });
    instance.on('error', error => {
      rejectReady(error);
      failed(instance, error);
    });
    instance.on('exit', code => {
      if (worker !== instance) return;
      const error = new Error(`Traffic history writer exited with code ${code}`);
      rejectReady(error);
      failed(instance, error);
    });
    return ready;
  }

  async function request(type, data = {}) {
    if (closed && type !== MESSAGE.CLOSE) throw new Error('Traffic history writer is closed');
    const initialization = start();
    const instance = worker;
    await initialization;
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      requests.set(id, { resolve, reject });
      if (worker !== instance) {
        requests.delete(id);
        reject(new Error('Traffic history writer restarted; retry the request'));
      } else {
        try {
          instance.postMessage({ type, id, ...data });
        } catch (error) {
          requests.delete(id);
          reject(error);
        }
      }
    });
  }

  function sampleData(sample, counters, ids) {
    return { sample, counters: [...counters], ids };
  }

  await start();
  return {
    snapshot: () => state,
    subscribe(callback) {
      listener = callback;
      return () => { if (listener === callback) listener = () => {}; };
    },
    enqueue(sample, counters, ids) {
      if (closed) throw new Error('Traffic history writer is closed');
      const message = sampleData(sample, counters, ids);
      const initialization = start();
      const instance = worker;
      initialization.then(() => {
        if (worker === instance) instance.postMessage({ type: MESSAGE.ENQUEUE, ...message });
      }).catch(error => notify({ type: MESSAGE.FAILURE, error }));
    },
    async record(sample, counters, ids, resetId) {
      state = await request(MESSAGE.RECORD, { ...sampleData(sample, counters, ids), resetId });
      return state;
    },
    async remove(id) {
      state = await request(MESSAGE.REMOVE, { subscriptionId: id });
      return state;
    },
    history(ids, range, options) {
      return request(MESSAGE.HISTORY, { subscriptionIds: ids, range, options });
    },
    async close() {
      if (closed) return;
      closed = true;
      if (!worker) return;
      const instance = worker;
      try {
        await request(MESSAGE.CLOSE);
      } finally {
        if (worker === instance) {
          worker = null;
          ready = null;
        }
        await instance.terminate();
      }
    },
  };
}
