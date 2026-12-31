import lodash from 'lodash';
import { DateTime } from 'luxon';

const formatOptions = DateTime.DATETIME_SHORT_WITH_SECONDS;

export function formatDateTime(value: string | number): string {
  const dateTime = lodash.isNumber(value) ? DateTime.fromMillis(value) : DateTime.fromISO(value);
  return dateTime.toLocaleString(formatOptions);
}

export function formatSeconds(seconds: number): string {
  return DateTime.fromSeconds(seconds).toLocaleString(formatOptions);
}

export function secondsToJsDate(seconds: number): Date {
  return DateTime.fromSeconds(seconds).toJSDate();
}
