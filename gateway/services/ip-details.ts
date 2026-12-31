import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { LRUCache } from 'lru-cache';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import type { Logger } from 'pino';
import { normalizeIp } from './index.ts';
import { IP_DETAILS_STATUS } from '../shared';

const DAY = 24 * 60 * 60 * 1000;
const RETRY_DELAY = 5 * 60 * 1000;
const MAX_ENTRIES = 2000;
const MAX_PENDING = 4;

export type IpDetailsFields = {
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  postal: string | null;
  latitude: number | null;
  longitude: number | null;
  isp: string | null;
  organization: string | null;
  asn: number | null;
  timezone: string | null;
};

export type IpDetailsLookup =
  | { status: typeof IP_DETAILS_STATUS.NOT_PUBLIC }
  | { status: typeof IP_DETAILS_STATUS.LOADING }
  | { status: typeof IP_DETAILS_STATUS.RATE_LIMITED }
  | { status: typeof IP_DETAILS_STATUS.UNAVAILABLE }
  | ({ status: typeof IP_DETAILS_STATUS.READY } & IpDetailsFields);

export type IpDetails = { lookup: (value: unknown) => IpDetailsLookup };

type LookupResponse = {
  success?: unknown;
  message?: unknown;
  country?: unknown;
  country_code?: unknown;
  region?: unknown;
  city?: unknown;
  postal?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  connection?: { asn?: unknown; isp?: unknown; org?: unknown } | null;
  timezone?: { id?: unknown } | null;
};

function parseDetails(body: unknown): IpDetailsFields {
  const response = (lodash.isObject(body) ? body : {}) as LookupResponse;
  if (response.success !== true) {
    throw new Error(`IP lookup rejected: ${lodash.isString(response.message) ? response.message : 'invalid response'}`);
  }
  const text = (value: unknown): string | null => {
    if (value === null || value === undefined || value === '') return null;
    if (!lodash.isString(value) || value.length > 256) throw new Error('Invalid IP lookup text field');
    return value;
  };
  const coordinate = (value: unknown, limit: number): number | null => {
    if (lodash.isNil(value)) return null;
    if (!lodash.isNumber(value) || !lodash.isFinite(value) || Math.abs(value) > limit) {
      throw new Error('Invalid IP lookup coordinates');
    }
    return value;
  };
  const asn = response.connection?.asn;
  if (!lodash.isNil(asn) && (!lodash.isNumber(asn) || !lodash.isSafeInteger(asn) || asn < 0)) {
    throw new Error('Invalid IP lookup ASN');
  }
  return {
    country: text(response.country),
    countryCode: text(response.country_code),
    region: text(response.region),
    city: text(response.city),
    postal: text(response.postal),
    latitude: coordinate(response.latitude, 90),
    longitude: coordinate(response.longitude, 180),
    isp: text(response.connection?.isp),
    organization: text(response.connection?.org),
    asn: lodash.isNumber(asn) ? asn : null,
    timezone: text(response.timezone?.id),
  };
}

export function createIpDetails({
  logger,
  onChange,
  fetch: fetchIp = globalThis.fetch,
  now = () => DateTime.now().toMillis(),
}: {
  logger: Logger;
  onChange: () => void;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}): IpDetails {
  let pending = 0;
  let retryAfter = 0;
  const cache = new LRUCache<string, IpDetailsLookup>({
    max: MAX_ENTRIES,
    ttl: DAY,
    fetchMethod: async (ip, _staleValue, { options }) => {
      pending += 1;
      try {
        const response = await fetchIp(`https://ipwho.is/${encodeURIComponent(ip)}`, {
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        });
        if (response.status === 429) {
          const header = response.headers.get('retry-after');
          const seconds = header === null ? NaN : Number(header);
          const reset = lodash.isFinite(seconds)
            ? DateTime.fromMillis(now())
                .plus({ seconds: Math.max(0, seconds) })
                .toMillis()
            : DateTime.fromHTTP(header ?? '').toMillis();
          retryAfter = Math.max(now() + RETRY_DELAY, lodash.isFinite(reset) ? reset : now() + DAY);
          throw new Error('IP lookup rate limit reached');
        }
        if (!response.ok) throw new Error(`IP lookup HTTP ${response.status}`);
        return { status: IP_DETAILS_STATUS.READY, ...parseDetails(await response.json()) };
      } catch (error) {
        logger.warn({ ip, err: error }, 'IP details lookup failed');
        options.ttl = Math.max(RETRY_DELAY, retryAfter - now());
        return { status: IP_DETAILS_STATUS.UNAVAILABLE };
      } finally {
        pending -= 1;
        onChange();
      }
    },
  });

  return {
    lookup(value: unknown): IpDetailsLookup {
      if (!lodash.isString(value) || value.includes('%') || !isIP(value)) {
        return { status: IP_DETAILS_STATUS.NOT_PUBLIC };
      }
      const ip = normalizeIp(value);
      if (ipaddr.parse(ip).range() !== 'unicast') return { status: IP_DETAILS_STATUS.NOT_PUBLIC };
      const existing = cache.get(ip);
      if (existing) return existing;
      if (retryAfter > now()) return { status: IP_DETAILS_STATUS.RATE_LIMITED };
      if (pending >= MAX_PENDING) return { status: IP_DETAILS_STATUS.LOADING };
      void cache.fetch(ip).catch((error) => {
        logger.warn({ ip, err: error }, 'IP details cache fetch failed');
      });
      return { status: IP_DETAILS_STATUS.LOADING };
    },
  };
}
