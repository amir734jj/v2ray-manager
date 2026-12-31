import { readFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import lodash from 'lodash';
import type { Logger } from 'pino';
import { clientAddress, type TrustProxy } from '../services';
import { errorCode } from '../services';

const renderNotice = lodash.template(await readFile(new URL('../views/access-notice.html', import.meta.url), 'utf8'), {
  variable: 'notice',
});

type NoticeLocals = { title: string; message: string; advice: string; detail?: string };

export type AccessNoticeOptions = {
  blocklist: { has: (ip: string) => boolean };
  tunnels?: {
    subscriptionAccess: (token: string, ip: string) => Promise<{ maxConcurrentIps: number; ipLimitReached: boolean }>;
  };
  logger: Logger;
  trustProxy?: TrustProxy;
  trustCloudflareHeaders?: boolean | 'auto';
  subscriptionToken?: string;
};

export async function serveAccessNotice(
  request: IncomingMessage,
  response: ServerResponse,
  { blocklist, tunnels, logger, trustProxy, trustCloudflareHeaders, subscriptionToken }: AccessNoticeOptions,
) {
  const headers: OutgoingHttpHeaders = {
    'cache-control': 'no-store',
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "default-src 'none'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  function send(status: number, body: string) {
    response.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(body) });
    response.end(request.method === 'HEAD' ? undefined : body);
  }
  function notice(status: number, locals: NoticeLocals) {
    const body = renderNotice(locals);
    headers['content-type'] = 'text/html; charset=utf-8';
    send(status, body);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    headers.allow = 'GET, HEAD';
    send(405, 'Method Not Allowed\n');
    return;
  }
  try {
    const { ip } = clientAddress(
      { socket: request.socket, headers: request.headers as IncomingHttpHeaders & Record<string, string | undefined> },
      { logger, trustProxy, trustCloudflareHeaders },
    );
    if (!ip) {
      logger.warn('Access notice: client IP unavailable');
      send(503, 'Unable to determine your IP address. Contact the administrator.\n');
      return;
    }
    if (subscriptionToken !== undefined) {
      if (!tunnels) {
        logger.error('Subscription access notice: tunnel management unavailable');
        send(503, 'Unable to check this subscription. Contact the administrator.\n');
        return;
      }
      const { maxConcurrentIps, ipLimitReached } = await tunnels.subscriptionAccess(subscriptionToken, ip);
      notice(ipLimitReached ? 429 : 200, {
        title: ipLimitReached ? 'Subscription IP limit reached' : 'Subscription IP limit check',
        message: ipLimitReached
          ? 'This subscription has reached its concurrent IP limit'
          : "Your IP address is not restricted by this subscription's IP limit",
        advice: ipLimitReached
          ? 'Disconnect this subscription on another network and try again, or contact the administrator.'
          : 'If you still cannot connect, check the public blocked-IP page or contact the administrator for help.',
        detail:
          maxConcurrentIps > 0
            ? `This subscription allows up to ${maxConcurrentIps} simultaneous public IP addresses. Already-connected IPs may open more tunnels.`
            : 'This subscription has no concurrent IP limit.',
      });
      return;
    }
    const blocked = blocklist.has(ip);
    notice(blocked ? 403 : 200, {
      title: blocked ? 'Proxy access blocked' : 'Proxy access check',
      message: blocked ? 'Your IP address is blocked from using this proxy' : 'Your IP address is not blocked',
      advice: blocked
        ? 'Contact the administrator to ask about restoring access.'
        : 'If you still cannot connect, contact the administrator for help.',
    });
  } catch (error) {
    const failure = error as { status?: number; expose?: boolean; message?: string };
    if (subscriptionToken !== undefined && lodash.includes([403, 404], failure.status ?? 0) && failure.expose) {
      logger.warn({ status: failure.status }, 'Subscription access notice unavailable');
      send(failure.status as number, `${failure.message}\n`);
      return;
    }
    logger.error({ err: error, errorCode: errorCode(error) }, 'Access notice lookup failed');
    send(503, 'Unable to check access. Contact the administrator.\n');
  }
}
