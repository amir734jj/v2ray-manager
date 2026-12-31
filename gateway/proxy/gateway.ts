import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { TrustProxy } from '../services';
import { parseTunnelPath, serveAccessNotice } from './index.ts';

export type SubscriptionAccessCheck = (
  token: string,
  ip: string,
) => Promise<{ maxConcurrentIps: number; ipLimitReached: boolean }>;

export type GatewayHandlerOptions = {
  app: RequestHandler;
  routes: Map<string, string>;
  blocklist: { has: (ip: string) => boolean };
  tunnels?: { subscriptionAccess: SubscriptionAccessCheck };
  logger: Logger;
  trustProxy?: TrustProxy;
  trustCloudflareHeaders?: boolean | 'auto';
};

export function createGatewayHandler({
  app,
  routes,
  blocklist,
  tunnels,
  logger,
  trustProxy,
  trustCloudflareHeaders,
}: GatewayHandlerOptions) {
  return (request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const subscriptionNotice = /^\/subscriptions\/([^/]+)\/status$/.exec(path);
    if (path === '/blocked' || subscriptionNotice) {
      serveAccessNotice(request, response, {
        blocklist,
        tunnels,
        logger,
        trustProxy,
        trustCloudflareHeaders,
        subscriptionToken: subscriptionNotice?.[1],
      });
      return;
    }
    if (path === '/healthz') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('ok\n');
      return;
    }
    if (parseTunnelPath(path)) {
      response.writeHead(426, { 'content-type': 'text/plain' });
      response.end('WebSocket upgrade required\n');
      return;
    }
    if (routes.has(path)) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Shared tunnel paths are disabled\n');
      return;
    }
    (app as unknown as (request: IncomingMessage, response: ServerResponse) => void)(request, response);
  };
}
