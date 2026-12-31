import express from 'express';
import { createAuth } from '../services';
import {
  createAuthController,
  createUsersController,
  createConnectionsController,
  createBlocklistController,
  createStatusController,
  createResourceHistoryController,
  createPagesController,
} from './index.ts';

import type {
  Accounts,
  BlocklistControls,
  ConnectionService,
  GatewayDiagnostics,
  IpDetails,
  ResourceHistory,
} from '../shared';

export type FrontendControllerOptions = {
  blocklist: BlocklistControls;
  accounts: Accounts;
  tunnels: ConnectionService | undefined;
  resourceHistory: ResourceHistory;
  ipDetails: IpDetails;
  diagnostics: GatewayDiagnostics;
  secureCookies: boolean;
};

export function createFrontendController({
  blocklist,
  accounts,
  tunnels,
  resourceHistory,
  ipDetails,
  diagnostics,
  secureCookies = true,
}: FrontendControllerOptions) {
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
