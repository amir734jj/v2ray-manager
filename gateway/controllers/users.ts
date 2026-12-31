import express, { type Request, type Response } from 'express';
import { activateAccount, gatewayEvents, sameOrigin, usersSnapshot } from '../services';
import type { Accounts, Auth } from '../shared';
import { GATEWAY_EVENT } from '../shared';

export function createUsersController({ accounts, auth }: { accounts: Accounts; auth: Auth }) {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.get('/api/users', auth.requireUser, auth.requireAdmin, async (_request: Request, response: Response) => {
    response.json(await usersSnapshot(accounts));
  });
  router.post(
    '/api/users/:id/activate',
    auth.requireUser,
    auth.requireAdmin,
    sameOrigin,
    async (request: Request, response: Response) => {
      const user = await activateAccount(accounts, String(request.params.id));
      gatewayEvents.emit(GATEWAY_EVENT.USERS);
      response.json({ user });
    },
  );
  return router;
}
