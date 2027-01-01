import pino, { type DestinationStream, type Logger } from 'pino';
import pretty from 'pino-pretty';
import lodash from 'lodash';

export function formatLogText(value: unknown): string {
  return String(value).replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f]/g,
    (character) => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`,
  );
}

const HIDDEN_LOG_KEYS = ['level', 'time', 'msg'];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
const MAX_VALUE_LENGTH = 64;
const MAX_USER_AGENT_LENGTH = 56;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T/;

// Shorter, friendlier names for the most common log fields.
const FIELD_ALIASES: Record<string, string> = {
  subscriptionName: 'subscription',
  ip: 'client',
  statusCode: 'status',
  handshakeMs: 'handshake',
  durationMs: 'duration',
  connectionId: 'connection',
  tunnelId: 'tunnel',
  errorCode: 'code',
  activeIpCount: 'activeIps',
  maxConcurrentIps: 'maxIps',
  firstObservedClose: 'firstClose',
};

// Fields are shown in this order so lines start with the useful context (who, where, result).
const FIELD_ORDER = [
  'subscriptionName',
  'ip',
  'protocol',
  'transport',
  'statusCode',
  'handshakeMs',
  'durationMs',
  'reason',
  'errorCode',
  'errorName',
  'status',
  'country',
  'activeIpCount',
  'maxConcurrentIps',
  'port',
  'proxyHosts',
  'addresses',
  'connectionId',
  'tunnelId',
  'userAgent',
  'observedAt',
  'connectedAt',
  'closedAt',
];

type ErrorLike = { message?: unknown; stack?: unknown; type?: unknown };

function configuredLevel(): string {
  const level = (process.env.GATEWAY_LOG_LEVEL ?? '').toLowerCase();
  return lodash.includes(LOG_LEVELS, level) ? level : 'info';
}

function truncate(value: string, maximum = MAX_VALUE_LENGTH): string {
  return value.length > maximum ? `${value.slice(0, maximum - 1)}…` : value;
}

function displayKey(key: string): string {
  return FIELD_ALIASES[key] ?? key;
}

function fieldValue(key: string, value: unknown): string {
  if (value === null) return 'null';
  if (key === 'durationMs' && typeof value === 'number') {
    if (value >= 1000) return `${(value / 1000).toFixed(value >= 10000 ? 1 : 2)}s`;
    return `${value.toFixed(value < 10 ? 1 : 0)}ms`;
  }
  if (key.endsWith('Ms') && typeof value === 'number') return `${value.toFixed(1)}ms`;
  if ((key === 'connectionId' || key === 'tunnelId') && typeof value === 'string' && UUID_PATTERN.test(value))
    return value.slice(0, 8);
  if (
    (key === 'observedAt' || key === 'connectedAt' || key === 'closedAt') &&
    typeof value === 'string' &&
    ISO_TIMESTAMP_PATTERN.test(value)
  )
    return value.replace(ISO_TIMESTAMP_PATTERN, '').replace(/Z$/, '');
  if (key === 'userAgent' && typeof value === 'string') return truncate(value, MAX_USER_AGENT_LENGTH);
  if (lodash.isArray(value)) return truncate(lodash.map(value, formatLogText).join(', '));
  return truncate(formatLogText(value));
}

function isErrorLike(value: unknown): value is ErrorLike {
  return lodash.isObject(value) && !lodash.isArray(value) && 'stack' in value;
}

function formatError(value: ErrorLike): string[] {
  const message = value.message ? formatLogText(value.message) : formatLogText(value.type ?? 'Error');
  const lines = [`  error: ${message}`];
  if (typeof value.stack === 'string') {
    const stackLines = value.stack.split(/\r?\n/);
    if (value.message && stackLines[0]?.includes(String(value.message))) stackLines.shift();
    for (const line of stackLines) lines.push(`    ${formatLogText(line)}`);
  }
  return lines;
}

function formatLogFields(log: Record<string, unknown>, messageKey: string) {
  const ordered = lodash.sortBy(
    lodash.filter(lodash.toPairs(log), ([key]) => !lodash.includes(HIDDEN_LOG_KEYS, key) && key !== messageKey),
    ([key]) => {
      const index = FIELD_ORDER.indexOf(key);
      return index === -1 ? FIELD_ORDER.length : index;
    },
  );
  const parts: string[] = [];
  const errors: string[] = [];
  function appendNested(prefix: string, value: Record<string, unknown>) {
    for (const [childKey, childValue] of lodash.toPairs(value)) {
      if (childValue === undefined) continue;
      const nextPrefix = `${prefix}.${displayKey(childKey)}`;
      if (lodash.isPlainObject(childValue)) {
        appendNested(nextPrefix, childValue as Record<string, unknown>);
      } else if (isErrorLike(childValue)) {
        errors.push(...formatError(childValue));
      } else {
        parts.push(`${nextPrefix}=${fieldValue(childKey, childValue)}`);
      }
    }
  }
  for (const [key, value] of ordered) {
    if (value !== undefined) {
      if (isErrorLike(value)) {
        errors.push(...formatError(value));
      } else if (lodash.isPlainObject(value)) {
        const nested = value as Record<string, unknown>;
        if (key === 'socketError' && typeof nested.code === 'string') {
          const syscall = nested.syscall ? ` (${formatLogText(nested.syscall)})` : '';
          parts.push(`socketError=${formatLogText(nested.side ?? 'unknown')}:${formatLogText(nested.code)}${syscall}`);
        } else if (key === 'firstObservedClose' && typeof nested.side === 'string' && typeof nested.event === 'string') {
          parts.push(`firstClose=${formatLogText(nested.side)}:${formatLogText(nested.event)}`);
        } else {
          appendNested(formatLogText(displayKey(key)), nested);
        }
      } else {
        parts.push(`${formatLogText(displayKey(key))}=${fieldValue(key, value)}`);
      }
    }
  }
  return { fields: parts.join(' '), errors };
}

export function createGatewayLogger(destination: DestinationStream = pino.destination({ sync: false })): Logger {
  return pino(
    {
      base: undefined,
      level: configuredLevel(),
      redact: {
        paths: [
          'headers.authorization',
          'headers["proxy-authorization"]',
          'headers.cookie',
          'headers["set-cookie"]',
          'headers["x-api-key"]',
          'headers["cf-access-jwt-assertion"]',
        ],
        censor: '[REDACTED]',
      },
    },
    pretty({
      destination,
      colorize: false,
      translateTime: 'UTC:HH:MM:ss',
      singleLine: false,
      hideObject: true,
      errorLikeObjectKeys: [],
      messageFormat(log, messageKey) {
        const record = log as Record<string, unknown>;
        // Messages may intentionally be multi-line (for example the periodic connection snapshot table).
        const message = record[messageKey] === undefined ? '' : String(record[messageKey]);
        const { fields, errors } = formatLogFields(record, messageKey);
        return lodash.join([[message, fields].filter(Boolean).join('  '), ...errors], '\n');
      },
    }),
  );
}
