import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import dns from 'node:dns/promises';
import lodash from 'lodash';
import proxyaddr from 'proxy-addr';
import type { Logger } from 'pino';
import { normalizeIp, errorCode } from './index.ts';

import { staticConfig } from '../config';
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

const isCloudflare = compileTrust(staticConfig.proxy.cloudflareRanges);
const isPrivateProxy = compileTrust('uniquelocal');
const trustNone = compileTrust([]);
const ignoredDiscoveryErrors = ['ENOTFOUND', 'ENODATA', 'EAI_AGAIN', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'];

export async function discoverTrustedProxies(logger: Logger) {
  const proxyHosts = [...staticConfig.proxy.hosts];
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
    }, staticConfig.proxy.discoveryIntervalSeconds * 1000);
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
