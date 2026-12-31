export function createDestinationSummary({ logger, classify }) {
  const cache = new Map();

  async function summarize(destinations, retentionHours) {
    const fullGroups = [...destinations].map(([id, rows]) => [id, rows ?? []]);
    const signatureGroups = [...destinations].map(([id, rows]) => [
      id,
      (rows ?? []).map((row) => String(row.domain ?? '').toLowerCase()).sort(),
    ]);
    const signature = JSON.stringify([
      retentionHours,
      signatureGroups.sort((left, right) => left[0].localeCompare(right[0])),
    ]);
    if (cache.has(signature)) return cache.get(signature);
    let result;
    try {
      result = await classify(fullGroups, retentionHours);
    } catch (error) {
      logger.warn({ err: error }, 'Destination summary classifier failed');
      throw error;
    }
    if (cache.size >= 20) cache.delete(cache.keys().next().value);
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
