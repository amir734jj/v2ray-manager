import createError from 'http-errors';
import lodash from 'lodash';
import { z } from 'zod';

export const UUID_SOURCE = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export const UUID_PATTERN = new RegExp(`^${UUID_SOURCE}$`);
const UUID_PATTERN_CASE_INSENSITIVE = new RegExp(`^${UUID_SOURCE}$`, 'i');

export const uuidSchema = z.string().regex(UUID_PATTERN);
const subscriptionTokenSchema = z.union([uuidSchema, z.string().regex(/^[a-f0-9]{64}$/)]);
const destinationCursorSchema = z.tuple([
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  uuidSchema,
  z.string().min(1).max(253),
]);
const subscriptionNameSchema = z.string().trim().min(1).max(128);
const ipLimitSchema = z.number().int().min(0).max(2147483647);
const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_.-]{2,63}$/);
const passwordSchema = z.string().min(10).max(128);

export function isUuid(value: unknown): value is string {
  return lodash.isString(value) && UUID_PATTERN.test(value);
}

export function isUuidCaseInsensitive(value: unknown): value is string {
  return lodash.isString(value) && UUID_PATTERN_CASE_INSENSITIVE.test(value);
}

export function isSubscriptionToken(value: unknown): value is string {
  return subscriptionTokenSchema.safeParse(value).success;
}

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, message: string, status = 400): T {
  const result = schema.safeParse(value);
  if (!result.success) throw createError(status, message);
  return result.data;
}

export function parseSubscriptionName(name: unknown): string {
  return parseOrThrow(subscriptionNameSchema, name, 'Subscription name must contain 1-128 characters');
}

export function parseIpLimit(value: unknown): number {
  return parseOrThrow(
    ipLimitSchema,
    value,
    'Concurrent IP limit must be a whole number from 0 to 2147483647; use 0 for unlimited',
  );
}

export function parseCredentials(body: unknown): { username: string; password: string } {
  const input = lodash.isObject(body) ? (body as { username?: unknown; password?: unknown }) : {};
  const username = parseOrThrow(
    usernameSchema,
    input.username,
    'Username must be 3-64 characters: letters, numbers, dots, underscores or hyphens',
  );
  const password = parseOrThrow(passwordSchema, input.password, 'Password must be 10-128 characters');
  return { username, password };
}

export type DestinationCursor = { lastSeen: number; connectionId: string; domain: string };

export function parseDestinationCursor(value: unknown): DestinationCursor | null {
  if (value === undefined) return null;
  const invalid = () => createError(400, 'Invalid destination cursor');
  if (!lodash.isString(value) || value.length > 768 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  let tuple: unknown;
  try {
    tuple = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalid();
  }
  const result = destinationCursorSchema.safeParse(tuple);
  if (!result.success) throw invalid();
  const [lastSeen, connectionId, domain] = result.data;
  return { lastSeen, connectionId, domain };
}

const gatewayEnvSchema = z.object({
  V2RAY_GRPC_HOST: z.string().optional(),
  V2RAY_HTTPUPGRADE_HOST: z.string().optional(),
  V2RAY_XHTTP_HOST: z.string().optional(),
  V2RAY_UPSTREAM_HOST: z.string().default('v2ray'),
  GATEWAY_TRUST_CLOUDFLARE_HEADERS: z
    .enum(['auto', 'true', 'false'], { error: 'GATEWAY_TRUST_CLOUDFLARE_HEADERS must be auto, true or false' })
    .default('auto'),
  GATEWAY_SECURE_COOKIES: z
    .enum(['true', 'false'], { error: 'GATEWAY_SECURE_COOKIES must be true or false' })
    .default('true'),
  GATEWAY_TUNNEL_DIAGNOSTICS: z
    .enum(['true', 'false'], { error: 'GATEWAY_TUNNEL_DIAGNOSTICS must be true or false' })
    .default('false'),
});

export function loadGatewayEnv(env: NodeJS.ProcessEnv = process.env) {
  const result = gatewayEnvSchema.safeParse(env);
  if (!result.success) throw new Error(result.error.issues[0].message);
  const raw = result.data;
  const trustCloudflareHeaders: boolean | 'auto' =
    raw.GATEWAY_TRUST_CLOUDFLARE_HEADERS === 'auto' ? 'auto' : raw.GATEWAY_TRUST_CLOUDFLARE_HEADERS === 'true';
  return {
    grpcHost: raw.V2RAY_GRPC_HOST || undefined,
    httpUpgradeHost: raw.V2RAY_HTTPUPGRADE_HOST || undefined,
    xhttpHost: raw.V2RAY_XHTTP_HOST || undefined,
    upstreamHost: raw.V2RAY_UPSTREAM_HOST,
    trustCloudflareHeaders,
    secureCookies: raw.GATEWAY_SECURE_COOKIES === 'true',
    tunnelDiagnostics: raw.GATEWAY_TUNNEL_DIAGNOSTICS === 'true',
  };
}
