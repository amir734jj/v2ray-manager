import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import dns from 'node:dns/promises';
import lodash from 'lodash';
import proxyaddr from 'proxy-addr';
import type { Logger } from 'pino';
import { normalizeIp, errorCode } from './index.ts';

import { UNKNOWN } from '../shared';

export type TrustProxy = (address: string) => boolean;
export type ClientAddressHeaders = Record<string, string | string[] | undefined>;
export type ClientAddressRequest = { socket: { remoteAddress?: string }; headers: ClientAddressHeaders };
export type ClientAddressOptions = {
  trustProxy?: TrustProxy;
  trustCloudflareHeaders?: boolean | 'auto';
  logger: Logger;
};

function compileTrust(value: string | string[]): TrustProxy {
  const compiled = proxyaddr.compile(value);
  return (address: string) => compiled(address, 0);
}

// https://www.cloudflare.com/ips/
const isCloudflare = compileTrust([
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
]);
const isPrivateProxy = compileTrust('uniquelocal');
const trustNone = compileTrust([]);
const ignoredDiscoveryErrors = ['ENOTFOUND', 'ENODATA', 'EAI_AGAIN', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'];

export async function discoverTrustedProxies(logger: Logger) {
  const proxyHosts = ['coolify-proxy'];
  if (process.env.COOLIFY_RESOURCE_UUID) {
    proxyHosts.push(`coolify-proxy.${process.env.COOLIFY_RESOURCE_UUID}`);
  }
  let trustProxy: TrustProxy = trustNone;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let previousState: string | undefined;

  async function refresh() {
    let records: { address: string; family: number }[];
    try {
      records = lodash.flatten(await Promise.all(lodash.map(proxyHosts, (host) => dns.lookup(host, { all: true }))));
    } catch (error) {
      const code = errorCode(error);
      if (!code || !lodash.includes(ignoredDiscoveryErrors, code)) throw error;
      if (stopped) return;
      trustProxy = trustNone;
      if (previousState !== code) {
        logger.warn(
          { proxyHosts, errorCode: code },
          'Reverse proxy discovery unavailable; forwarded IP headers are ignored until Docker DNS recovers',
        );
      }
      previousState = code;
      return;
    }
    if (stopped) return;
    const addresses = lodash.sortBy(
      lodash.filter(lodash.uniq(lodash.map(records, (record) => normalizeIp(record.address))), isPrivateProxy),
    );
    trustProxy = compileTrust(addresses);
    const state = lodash.join(addresses, ',');
    if (previousState !== state) {
      if (addresses.length) logger.info({ proxyHosts, addresses }, 'Discovered trusted reverse proxy');
      else logger.warn('Reverse proxy DNS returned no private addresses; forwarded IP headers are ignored');
    }
    previousState = state;
  }

  function schedule() {
    timer = setTimeout(() => {
      refresh()
        .catch((error) => {
          if (stopped) return;
          trustProxy = trustNone;
          previousState = undefined;
          logger.error({ err: error }, 'Reverse proxy discovery failed unexpectedly; forwarded IP headers are ignored');
        })
        .finally(() => {
          if (!stopped) schedule();
        });
    }, 30000);
    timer.unref();
  }

  await refresh();
  schedule();
  return {
    trustProxy: (address: string): boolean => trustProxy(address),
    close() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

function validIp(value: unknown): value is string {
  return lodash.isString(value) && !value.includes('%') && isIP(value) !== 0;
}

export function clientAddress(
  request: ClientAddressRequest,
  { trustProxy = trustNone, trustCloudflareHeaders = 'auto', logger }: ClientAddressOptions,
): { ip: string | null; country: string } {
  const { headers } = request;
  let ip: string | null = request.socket.remoteAddress ? normalizeIp(request.socket.remoteAddress) : null;
  if (ip && trustProxy(ip) && headers['x-forwarded-for'] !== undefined) {
    const value = headers['x-forwarded-for'];
    const chain = lodash.isString(value) ? lodash.map(value.split(','), (address) => address.trim()) : [];
    if (!chain.length || lodash.some(chain, (address) => !validIp(address))) {
      logger.warn('Gateway connection metadata: invalid X-Forwarded-For ignored');
    } else {
      ip = normalizeIp(
        proxyaddr(
          {
            socket: request.socket,
            headers: { 'x-forwarded-for': lodash.join(chain, ',') },
          } as unknown as IncomingMessage,
          trustProxy,
        ),
      );
    }
  }
  let country: string | null = null;
  const cloudflareSource = Boolean(ip && isCloudflare(ip));
  if (trustCloudflareHeaders !== false && cloudflareSource && ip) {
    const clientIp = headers['cf-connecting-ip'];
    const clientCountry = headers['cf-ipcountry'];
    if (validIp(clientIp)) {
      ip = normalizeIp(clientIp);
      if (lodash.isString(clientCountry) && /^(?:[A-Z]{2}|T1)$/.test(clientCountry)) {
        country = clientCountry;
      } else if (clientCountry !== undefined) {
        logger.warn('Gateway connection metadata: invalid CF-IPCountry ignored');
      }
    } else if (clientIp !== undefined) {
      logger.warn('Gateway connection metadata: invalid CF-Connecting-IP ignored');
    }
  }
  return { ip, country: country && country !== 'XX' ? country : UNKNOWN };
}
