import lodash from 'lodash';
import { LRUCache } from 'lru-cache';
import type { Logger } from 'pino';
import type { DestinationListEntry, DestinationSummary } from '../database';

export type DestinationGroups = Map<string, DestinationListEntry[]>;
export type DestinationSummaryMap = Map<string, DestinationSummary>;
export type DestinationClassifier = (
  groups: [string, { domain?: string }[]][],
  retentionHours: number,
) => Promise<DestinationSummaryMap>;

// Summaries are descriptive, so a result is reused for this long even when new domains appear;
// this keeps the classifier worker from being started on every listing refresh.
const REFRESH_MS = 5 * 60_000;

export function createDestinationSummary({
  logger,
  classify,
  refreshMs = REFRESH_MS,
  now = () => Date.now(),
}: {
  logger: Logger;
  classify: DestinationClassifier;
  refreshMs?: number;
  now?: () => number;
}) {
  const cache = new LRUCache<string, { signature: string; computedAt: number; result: DestinationSummaryMap }>({
    max: 20,
  });
  const pending = new Map<string, Promise<DestinationSummaryMap>>();

  async function summarize(destinations: DestinationGroups, retentionHours: number): Promise<DestinationSummaryMap> {
    const signatureGroups: [string, string[]][] = lodash.sortBy(
      lodash.map(Array.from(destinations), ([id, rows]): [string, string[]] => [
        id,
        lodash.sortBy(lodash.map(rows ?? [], (row) => String(row.domain ?? '').toLowerCase())),
      ]),
      (group) => group[0],
    );
    const key = JSON.stringify([retentionHours, lodash.map(signatureGroups, (group) => group[0])]);
    const signature = JSON.stringify(signatureGroups);
    const cached = cache.get(key);
    if (cached && (cached.signature === signature || now() - cached.computedAt < refreshMs)) return cached.result;

    const inFlight = pending.get(key);
    if (inFlight) return inFlight;

    const fullGroups: [string, DestinationListEntry[]][] = lodash.map(
      Array.from(destinations),
      ([id, rows]): [string, DestinationListEntry[]] => [id, rows ?? []],
    );
    const request = Promise.resolve().then(() => classify(fullGroups, retentionHours));
    pending.set(key, request);
    try {
      const result = await request;
      if (pending.get(key) === request) cache.set(key, { signature, computedAt: now(), result });
      return result;
    } catch (error) {
      logger.warn({ err: error }, 'Destination summary classifier failed');
      throw error;
    } finally {
      if (pending.get(key) === request) pending.delete(key);
    }
  }

  return {
    summarize,
    close() {
      cache.clear();
      pending.clear();
    },
  };
}
