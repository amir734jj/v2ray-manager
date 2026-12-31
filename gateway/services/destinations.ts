import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import type { Logger } from 'pino';
import { errorCode, originalErrorCode } from './index.ts';
import { COLLECTION_STATUS, type CollectionStatus } from '../shared';
import type { DestinationObservation } from '../database';

const MAX_PENDING = 10000;

export type DestinationLogStream = {
  on(event: 'metadata', listener: () => void): DestinationLogStream;
  on(event: 'data', listener: (response: { message?: unknown }) => void): DestinationLogStream;
  on(event: 'error', listener: (error: unknown) => void): DestinationLogStream;
  on(event: 'end', listener: () => void): DestinationLogStream;
  cancel(): void;
};

export type DestinationStore = {
  record: (observations: DestinationObservation[], ids: string[]) => Promise<void>;
  remove: (id: string) => Promise<void>;
};

export type DestinationMonitorOptions = {
  api: { followLogs: () => DestinationLogStream };
  store: DestinationStore;
  listIds: () => Promise<string[]>;
  logger: Logger;
  onChange: () => void;
  clock?: () => number;
};

export function parseDestination(message: unknown): { connectionId: string; domain: string } | null {
  if (!lodash.isString(message) || message.length > 4096) return null;
  const match =
    /^\S+ accepted (?:tcp|udp):([^\s:]+):([0-9]{1,5})(?: \[[^\]\r\n]*\])? email: connection-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(
      message,
    );
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return null;
  if (/[/\\@?#%]/.test(match[1])) return null;
  const domain = domainToASCII(match[1]).toLowerCase().replace(/\.$/, '');
  if (
    !domain ||
    domain.length > 253 ||
    isIP(domain) ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(domain)
  )
    return null;
  return { connectionId: match[3], domain };
}

export function createDestinationMonitor({
  api,
  store,
  listIds,
  logger,
  onChange,
  clock = () => DateTime.now().toMillis(),
}: DestinationMonitorOptions) {
  let pending = new Map<string, DestinationObservation>();
  let stream: DestinationLogStream | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  let connected = false;
  let streamError: string | null = null;
  let storageError: string | null = null;
  let overflow = false;
  let previousOverflow = false;
  let pendingFlush: Promise<void> | null = null;
  const removedIds = new Set<string>();

  function failed(error?: unknown) {
    if (stopping || retry) return;
    const failedStream = stream;
    stream = undefined;
    connected = false;
    streamError =
      'Domain collection is unavailable; recent destinations may be incomplete. Check V2Ray LoggerService and gateway logs.';
    logger.warn({ errorCode: errorCode(error) }, 'V2Ray destination log stream disconnected');
    retry = setTimeout(() => {
      retry = undefined;
      connect();
    }, 5000);
    retry.unref();
    failedStream?.cancel();
    onChange();
  }

  function connect() {
    try {
      stream = api.followLogs();
      stream.on('metadata', () => {
        connected = true;
        streamError = null;
        onChange();
      });
      stream.on('data', (response) => {
        const destination = parseDestination(response.message);
        if (!destination) return;
        const key = `${destination.connectionId}:${destination.domain}`;
        if (!pending.has(key) && pending.size >= MAX_PENDING) {
          if (!overflow) {
            logger.warn('Destination collection buffer is full; some domain observations were dropped');
            overflow = true;
            onChange();
          }
          return;
        }
        pending.set(key, { ...destination, lastSeen: clock() });
      });
      stream.on('error', failed);
      stream.on('end', () => failed());
    } catch (error) {
      failed(error);
    }
  }

  return {
    start: connect,
    stop() {
      stopping = true;
      if (retry) clearTimeout(retry);
      stream?.cancel();
    },
    status(): { status: CollectionStatus; error: string | null } {
      let status: CollectionStatus = connected ? COLLECTION_STATUS.READY : COLLECTION_STATUS.LOADING;
      if (streamError || storageError || overflow || previousOverflow) status = COLLECTION_STATUS.ERROR;
      const errors = [
        streamError,
        storageError,
        overflow || previousOverflow
          ? 'Some domain observations were dropped because the collection buffer was full.'
          : null,
      ];
      return {
        status,
        error: lodash.join(lodash.compact(errors), ' ') || null,
      };
    },
    flush(): Promise<void> {
      if (pendingFlush) return pendingFlush;
      pendingFlush = flush().finally(() => {
        pendingFlush = null;
        onChange();
      });
      return pendingFlush;
    },
    async remove(id: string): Promise<void> {
      removedIds.add(id);
      for (const [key, observation] of pending) {
        if (observation.connectionId === id) pending.delete(key);
      }
      await pendingFlush;
      await store.remove(id);
    },
  };

  async function flush(): Promise<void> {
    const batch = pending;
    pending = new Map();
    const dropped = overflow;
    overflow = false;
    try {
      const ids = await listIds();
      const activeIds = lodash.filter(ids, (id) => !removedIds.has(id));
      await store.record([...batch.values()], activeIds);
      const knownIds = new Set(ids);
      for (const id of removedIds) {
        if (!knownIds.has(id)) removedIds.delete(id);
      }
      storageError = null;
      previousOverflow = dropped;
    } catch (error) {
      storageError =
        'Recent destinations could not be saved; displayed history may be stale. Check gateway logs and the SQLite store.';
      logger.warn(
        {
          errorName: lodash.isError(error) ? error.name : undefined,
          errorCode: originalErrorCode(error) ?? errorCode(error),
        },
        'Destination persistence failed',
      );
      for (const [key, observation] of batch) {
        if (!pending.has(key)) {
          if (pending.size >= MAX_PENDING) {
            overflow = true;
            break;
          }
          pending.set(key, observation);
        }
      }
    }
  }
}
