import { createBackgroundWorker } from './index.ts';
import type { ConnectionSnapshotPayload, ResourceSample } from './index.ts';

export async function createResourceHistory(path: string) {
  const worker = await createBackgroundWorker(path);
  return {
    trafficUsage: worker.trafficUsage,
    subscriptionActivity: worker.subscriptionActivity,
    destinations: worker.destinations,
    classify: worker.classify,
    record: (sample: ResourceSample) => worker.recordResourceSample(sample),
    read: (range: string) => worker.readResourceHistory(range),
    formatConnectionSnapshot: (snapshot: ConnectionSnapshotPayload) => worker.formatConnectionSnapshot(snapshot),
    close: () => worker.close(),
  };
}
