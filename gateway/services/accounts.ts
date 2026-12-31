import { createHash, randomBytes, scrypt as deriveKey, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import * as argon2 from 'argon2';
import createError from 'http-errors';
import lodash from 'lodash';
import { publicUser, type PublicUser, initializeUsers, initializeSessions } from '../database';

import { isUuidCaseInsensitive, parseCredentials } from '../schema';

type UsersStore = Awaited<ReturnType<typeof initializeUsers>>;
type SessionsStore = Awaited<ReturnType<typeof initializeSessions>>;
export type Accounts = { users: UsersStore; sessions: SessionsStore; dummyHash: string };
type UsersAccountStore = { users: UsersStore };

const deriveKeyAsync = (password: string, salt: string, keylen: number, options: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    deriveKey(password, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });

export const SESSION_SECONDS = 7 * 24 * 60 * 60;
const legacyKeyOptions: ScryptOptions = { N: 32768, maxmem: 64 * 1024 * 1024 };
const legacyHashPattern = /^[a-f0-9]{32}:[a-f0-9]{128}$/;
const argonOptions: argon2.HashOptions = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};
const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

export function credentials(body: unknown): { username: string; password: string } {
  return parseCredentials(body);
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, argonOptions);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!legacyHashPattern.test(hash)) return argon2.verify(hash, password);
  const [salt, encoded] = hash.split(':');
  const key = await deriveKeyAsync(password, salt, 64, legacyKeyOptions);
  const expected = Buffer.from(encoded, 'hex');
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export async function initializeAccounts({
  users,
  sessions,
}: {
  users: UsersStore;
  sessions: SessionsStore;
}): Promise<Accounts> {
  return {
    users,
    sessions,
    dummyHash: await hashPassword(randomBytes(32).toString('hex')),
  };
}

export async function registerAccount({ users }: UsersAccountStore, body: unknown): Promise<PublicUser> {
  const { username, password } = credentials(body);
  const passwordHash = await hashPassword(password);
  return publicUser(await users.register({ username, passwordHash }));
}

export async function verifyAccount(
  { users, dummyHash }: UsersAccountStore & { dummyHash: string },
  body: unknown,
): Promise<PublicUser> {
  const { username, password } = credentials(body);
  const user = await users.findByUsername(username);
  const valid = await verifyPassword(password, user?.passwordHash ?? dummyHash);
  if (!user || !valid) throw createError(401, 'Invalid username or password');
  if (!user.active) throw createError(403, 'Your account is awaiting administrator activation');
  if (legacyHashPattern.test(user.passwordHash)) {
    const updated = await users.upgradePassword(user.id, user.passwordHash, await hashPassword(password));
    if (updated !== 1) throw createError(409, 'Account changed during login; please try again');
  }
  return publicUser(user);
}

export async function createSession({ sessions }: Pick<Accounts, 'sessions'>, user: PublicUser): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await sessions.create(digest(token), user.id, SESSION_SECONDS);
  return token;
}

export async function authenticateSession(
  { users, sessions }: Pick<Accounts, 'users' | 'sessions'>,
  token: string | undefined,
): Promise<PublicUser | null> {
  if (!lodash.isString(token) || !/^[a-f0-9]{64}$/.test(token)) return null;
  const session = await sessions.findActive(digest(token));
  if (!session) return null;
  const user = await users.findById(session.userId);
  return user?.active ? publicUser(user) : null;
}

export async function revokeSession(
  { sessions }: Pick<Accounts, 'sessions'>,
  token: string | undefined,
): Promise<void> {
  if (lodash.isString(token) && /^[a-f0-9]{64}$/.test(token)) await sessions.revoke(digest(token));
}

export function listAccounts({ users }: UsersAccountStore): Promise<PublicUser[]> {
  return users.list();
}

export async function activateAccount({ users }: UsersAccountStore, id: string): Promise<PublicUser> {
  if (!isUuidCaseInsensitive(id)) {
    throw createError(400, 'Invalid user ID');
  }
  const user = await users.activate(id);
  if (!user) throw createError(404, 'User not found');
  return publicUser(user);
}
