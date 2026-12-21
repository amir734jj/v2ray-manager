import { Worker } from 'node:worker_threads';

export function createDestinationSummary({ logger }) {
  let worker;
  let nextId = 0;
  const requests = new Map();
  const cache = new Map();
  let closed = false;

  function failed(instance, error) {
    if (worker !== instance) return;
    worker = null;
    for (const request of requests.values()) request.reject(error);
    requests.clear();
    logger.warn({ err: error }, 'Destination summary classifier worker failed');
  }

  function start() {
    if (worker) return worker;
    const instance = new Worker(new URL('./destination-summary-worker.ts', import.meta.url));
    worker = instance;
    instance.on('message', message => {
      if (worker !== instance) return;
      const request = requests.get(message.id);
      if (!request) return;
      requests.delete(message.id);
      request.resolve(new Map(Object.entries(message.summaries)));
    });
    instance.on('error', error => failed(instance, error));
    instance.on('exit', code => {
      if (!closed && worker === instance) failed(instance, new Error(`Destination summary classifier exited with code ${code}`));
    });
    return instance;
  }

  async function summarize(destinations, retentionHours) {
    const fullGroups = [...destinations].map(([id, rows]) => [id, rows ?? []]);
    const signatureGroups = [...destinations].map(([id, rows]) => [
      id,
      (rows ?? []).map(row => String(row.domain ?? '').toLowerCase()).sort(),
    ]);
    const signature = JSON.stringify([retentionHours, signatureGroups.sort((left, right) => left[0].localeCompare(right[0]))]);
    if (cache.has(signature)) return cache.get(signature);
    const instance = start();
    const id = ++nextId;
    const result = await new Promise((resolve, reject) => {
      requests.set(id, { resolve, reject });
      try {
        instance.postMessage({ id, groups: fullGroups, retentionHours });
      } catch (error) {
        requests.delete(id);
        reject(error);
      }
    });
    if (cache.size >= 20) cache.delete(cache.keys().next().value);
    cache.set(signature, result);
    return result;
  }

  return {
    summarize,
    async close() {
      closed = true;
      const instance = worker;
      worker = null;
      for (const request of requests.values()) request.reject(new Error('Destination summary classifier is closed'));
      requests.clear();
      if (instance) await instance.terminate();
    },
  };
}
