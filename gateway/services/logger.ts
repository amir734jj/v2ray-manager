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

function formatFields(value: unknown, path: string): string[] {
  if (lodash.isObject(value)) {
    return lodash.flatMap(lodash.toPairs(value), ([key, child]) =>
      formatFields(child, `${path}.${formatLogText(key)}`),
    );
  }
  if (path.endsWith('.stack') && lodash.isString(value)) {
    return [`  ${path}:`, ...lodash.map(value.split(/\r?\n/), (line) => `    ${formatLogText(line)}`)];
  }
  return [`  ${path}: ${formatLogText(value)}`];
}

export function createGatewayLogger(destination: DestinationStream = pino.destination({ sync: false })): Logger {
  return pino(
    {
      base: undefined,
      errorKey: 'error',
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
        const fields = lodash.flatMap(
          lodash.filter(lodash.toPairs(log), ([key]) => !lodash.includes(['level', 'time', messageKey], key)),
          ([key, value]) => formatFields(value, formatLogText(key)),
        );
        return lodash.join([log[messageKey] ?? '', ...fields], '\n');
      },
    }),
  );
}
