type SnapshotEntry<T> = { expiresAt: number; promise?: Promise<T> };

export function createSnapshotCache<T>(
  load: () => T | Promise<T>,
  { ttl = 100, now = () => performance.now() }: { ttl?: number; now?: () => number } = {},
) {
  let entry: SnapshotEntry<T> | null = null;
  function get(): Promise<T> {
    if (entry && entry.expiresAt > now()) return entry.promise as Promise<T>;
    const current: SnapshotEntry<T> = { expiresAt: Infinity };
    current.promise = Promise.resolve()
      .then(load)
      .then(
        (value) => {
          if (entry !== current) return get();
          current.expiresAt = now() + ttl;
          return value;
        },
        (error: unknown) => {
          if (entry === current) entry = null;
          throw error;
        },
      );
    entry = current;
    return current.promise;
  }
  return {
    get,
    invalidate: () => {
      entry = null;
    },
  };
}
