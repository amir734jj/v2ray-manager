import { parseCookie } from 'cookie';
import createError from 'http-errors';
import lodash from 'lodash';
import type { IncomingHttpHeaders } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { Passport } from 'passport';
import { Strategy as CustomStrategy } from 'passport-custom';
import { Strategy as LocalStrategy } from 'passport-local';
import { authenticateSession, verifyAccount, type Accounts } from './index.ts';

export function isSameOrigin(headers: IncomingHttpHeaders): boolean {
  let origin: URL;
  try {
    origin = new URL(headers.origin ?? '');
  } catch {
    return false;
  }
  return lodash.includes(['http:', 'https:'], origin.protocol) && origin.host === headers.host;
}

export function sameOrigin(request: Request, _response: Response, next: NextFunction): void {
  if (!isSameOrigin(request.headers)) {
    next(createError(403, 'A same-origin request is required'));
    return;
  }
  next();
}

export function getSessionToken(request: { headers: IncomingHttpHeaders }, secureCookies: boolean): string | undefined {
  const cookieName = secureCookies ? '__Host-gateway_session' : 'gateway_session';
  return parseCookie(request.headers.cookie ?? '', { decode: (value) => value })[cookieName];
}

export function createAuth({ accounts, secureCookies = true }: { accounts: Accounts; secureCookies?: boolean }) {
  if (!accounts) throw new Error('Account storage is required');
  const passport = new Passport();
  const token = (request: Request) => getSessionToken(request, secureCookies);
  passport.use(
    'local',
    new LocalStrategy((username, password, done) => {
      verifyAccount(accounts, { username, password }).then((user) => done(null, user), done);
    }),
  );
  passport.use(
    'gateway-session',
    new CustomStrategy((request, done) => {
      authenticateSession(accounts, token(request as Request)).then((user) => done(null, user || false), done);
    }),
  );
  function requireUser(request: Request, response: Response, next: NextFunction): void {
    passport.authenticate(
      'gateway-session',
      { session: false },
      (error: Error | null, user: Express.User | false | null | undefined) => {
        if (error) {
          next(error);
          return;
        }
        if (!user) {
          response.status(401).json({ error: 'Please log in with an active account' });
          return;
        }
        request.user = user;
        next();
      },
    )(request, response, next);
  }
  function requireAdmin(request: Request, response: Response, next: NextFunction): void {
    if (!request.user?.admin) {
      response.status(403).json({ error: 'Administrator access is required' });
      return;
    }
    next();
  }
  return {
    passport,
    initialize: passport.initialize(),
    requireUser,
    requireAdmin,
  };
}
