import express, { type CookieOptions, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import createError from 'http-errors';
import {
  createSession,
  getSessionToken,
  registerAccount,
  revokeSession,
  sameOrigin,
  SESSION_SECONDS,
  gatewayEvents,
} from '../services';
import type { Accounts, Auth } from '../shared';
import { GATEWAY_EVENT } from '../shared';

export function createAuthController({
  accounts,
  auth,
  secureCookies = true,
}: {
  accounts: Accounts;
  auth: Auth;
  secureCookies?: boolean;
}) {
  const router = express.Router();
  const cookieName = secureCookies ? '__Host-gateway_session' : 'gateway_session';
  const cookieOptions: CookieOptions = {
    httpOnly: true,
    secure: secureCookies,
    sameSite: 'strict',
    path: '/',
  };
  const token = (request: { headers: Request['headers'] }) => getSessionToken(request, secureCookies);
  const authLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_request, _response, next) =>
      next(createError(429, 'Too many authentication attempts; retry in 15 minutes')),
  });
  router.use((request: Request, response: Response, next: NextFunction) => {
    if (request.method !== 'POST') {
      next();
      return;
    }
    sameOrigin(request, response, next);
  });
  router.use(express.json({ limit: '2kb' }));
  router.post('/register', authLimit, async (request: Request, response: Response) => {
    const user = await registerAccount(accounts, request.body);
    gatewayEvents.emit(GATEWAY_EVENT.USERS);
    response.status(201).json({ user });
  });
  router.post('/login', authLimit, (request: Request, response: Response, next: NextFunction) => {
    auth.passport.authenticate(
      'local',
      { session: false },
      async (error: Error | null, user: Express.User | false | null | undefined) => {
        if (error) {
          next(error);
          return;
        }
        if (!user) {
          next(createError(401, 'Invalid username or password'));
          return;
        }
        try {
          const newToken = await createSession(accounts, user);
          const oldToken = token(request);
          await revokeSession(accounts, oldToken);
          if (oldToken) gatewayEvents.emit(GATEWAY_EVENT.SESSION_REVOKED, oldToken);
          response.cookie(cookieName, newToken, { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });
          response.json({ user });
        } catch (sessionError) {
          next(sessionError);
        }
      },
    )(request, response, next);
  });
  router.post('/logout', async (request: Request, response: Response) => {
    const oldToken = token(request);
    await revokeSession(accounts, oldToken);
    if (oldToken) gatewayEvents.emit(GATEWAY_EVENT.SESSION_REVOKED, oldToken);
    response.clearCookie(cookieName, cookieOptions).sendStatus(204);
  });
  router.get('/me', auth.requireUser, (request: Request, response: Response) => response.json({ user: request.user }));
  return router;
}
