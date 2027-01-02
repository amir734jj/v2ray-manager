import Tinypool from 'tinypool';
import type { DestinationSummaries } from '../database';

// The Bayes classifier costs roughly 30 MB of resident memory. Keeping no warm workers lets the pool
// retire the classifier thread after it has been idle.
export function createDestinationClassifierWorker({ idleMs = 30_000 }: { idleMs?: number } = {}) {
  const pool = new Tinypool({
    filename: new URL('./destination-classifier-worker.ts', import.meta.url).href,
    minThreads: 0,
    maxThreads: 1,
    idleTimeout: idleMs,
    useAtomics: false,
  });
  let closed = false;

  async function summarize(
    groups: [string, { domain?: string }[]][],
    retentionHours: number,
  ): Promise<Map<string, DestinationSummaries[string]>> {
    if (closed) throw new Error('Destination classifier is closed');
    const summaries = (await pool.run({ groups, retentionHours })) as DestinationSummaries;
    return new Map(Object.entries(summaries));
  }

  return {
    summarize,
    running: () => pool.threads.length > 0,
    async close() {
      if (closed) return;
      closed = true;
      await pool.destroy();
    },
  };
}
