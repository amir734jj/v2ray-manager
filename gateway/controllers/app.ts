import express from 'express';
import { createAuth } from '../services';
import { createAuthController } from './auth.ts';
import { createUsersController } from './users.ts';
import { createConnectionsController } from './connections.ts';
import { createBlocklistController } from './blocklist.ts';
import { createStatusController } from './status.ts';
import { createResourceHistoryController } from './resource-history.ts';
import { createPagesController } from './pages.ts';

export function createFrontendController({
  blocklist,
  accounts,
  tunnels,
  resourceHistory,
  ipDetails,
  diagnostics,
  secureCookies = true,
} = {}) {
  const router = express.Router({ strict: true, caseSensitive: true });
  const auth = createAuth({ accounts, secureCookies });
  router.use(auth.initialize);
  router.use('/api/auth', createAuthController({ accounts, auth, secureCookies }));
  router.use(createUsersController({ accounts, auth }));
  router.use(createConnectionsController({ tunnels, auth }));
  router.use(createBlocklistController({ blocklist, auth }));
  router.use(
    createStatusController({
      blocklist,
      ipDetails,
      auth,
      diagnostics,
    }),
  );
  router.use(createResourceHistoryController({ resourceHistory, auth }));
  router.use(createPagesController());
  return router;
}
