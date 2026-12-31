import lodash from 'lodash';
import type { Logger } from 'pino';
import type { DestinationListEntry, DestinationSummary } from '../database';

export type DestinationGroups = Map<string, DestinationListEntry[]>;
export type DestinationSummaryMap = Map<string, DestinationSummary>;
export type DestinationClassifier = (
  groups: [string, { domain?: string }[]][],
  retentionHours: number,
) => Promise<DestinationSummaryMap>;

export function createDestinationSummary({ logger, classify }: { logger: Logger; classify: DestinationClassifier }) {
  const cache = new Map<string, DestinationSummaryMap>();

  async function summarize(destinations: DestinationGroups, retentionHours: number): Promise<DestinationSummaryMap> {
    const fullGroups: [string, DestinationListEntry[]][] = lodash.map(
      Array.from(destinations),
      ([id, rows]): [string, DestinationListEntry[]] => [id, rows ?? []],
    );
    const signatureGroups: [string, string[]][] = lodash.map(
      Array.from(destinations),
      ([id, rows]): [string, string[]] => [
        id,
        lodash.sortBy(lodash.map(rows ?? [], (row) => String(row.domain ?? '').toLowerCase())),
      ],
    );
    const signature = JSON.stringify([retentionHours, lodash.sortBy(signatureGroups, (group) => group[0])]);
    const cached = cache.get(signature);
    if (cached) return cached;
    let result: DestinationSummaryMap;
    try {
      result = await classify(fullGroups, retentionHours);
    } catch (error) {
      logger.warn({ err: error }, 'Destination summary classifier failed');
      throw error;
    }
    if (cache.size >= 20) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(signature, result);
    return result;
  }

  return {
    summarize,
    close() {
      cache.clear();
    },
  };
}
