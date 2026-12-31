import { createBackgroundWorker } from './background-worker-client.ts';

export async function createResourceHistory(path) {
  const worker = await createBackgroundWorker(path);
  return {
    trafficUsage: worker.trafficUsage,
    subscriptionActivity: worker.subscriptionActivity,
    destinations: worker.destinations,
    classify: worker.classify,
    record: (sample) => worker.recordResourceSample(sample),
    read: (range) => worker.readResourceHistory(range),
    formatConnectionSnapshot: (snapshot) => worker.formatConnectionSnapshot(snapshot),
    close: () => worker.close(),
  };
}
