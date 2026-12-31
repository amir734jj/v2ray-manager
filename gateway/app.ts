import express from 'express';
import lodash from 'lodash';
import { createFrontendController, type FrontendControllerOptions } from './controllers';
import { createSubscriptionsRouter } from './proxy';
import { createErrorHandler } from './services';
import type { GatewayLogger } from './shared';

const statusHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export function createGatewayApp({ logger, ...options }: FrontendControllerOptions & { logger: GatewayLogger }) {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.enable('strict routing');
  app.enable('case sensitive routing');
  app.use((request, response, next) => {
    response.set(statusHeaders);
    const { host } = request.headers;
    const websocketSources =
      lodash.isString(host) && /^(?:\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::[0-9]{1,5})?$/i.test(host)
        ? ` ws://${host} wss://${host}`
        : '';
    response.set(
      'content-security-policy',
      `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'${websocketSources}; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    next();
  });
  app.use(createSubscriptionsRouter({ tunnels: options.tunnels }));
  app.use(createFrontendController(options));
  app.use(createErrorHandler(logger));
  return app;
}
