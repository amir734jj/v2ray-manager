import lodash from 'lodash';
import Table from 'cli-table3';
import type { ConnectionSnapshotPayload } from '../database';

type ConnectionGroup = ConnectionSnapshotPayload['groups'][number];

function formatRate(bytesPerSecond: number | null): string {
  return bytesPerSecond === null ? 'collecting' : `${((bytesPerSecond * 8) / 1e6).toFixed(3)} Mbps`;
}

function table(headings: string[], rows: string[][]): string {
  const output = new Table({
    head: headings,
    chars: {
      top: '-',
      'top-mid': '',
      'top-left': '',
      'top-right': '',
      bottom: '',
      'bottom-mid': '',
      'bottom-left': '',
      'bottom-right': '',
      left: '',
      'left-mid': '',
      mid: '-',
      'mid-mid': '',
      right: '',
      'right-mid': '',
      middle: '',
    },
    style: {
      head: [],
      border: [],
      compact: true,
      'padding-left': 0,
      'padding-right': 2,
    },
  });
  output.push(...rows);
  return output.toString();
}

export function formatConnectionSnapshot({
  groups,
  protocols,
  subscriptionCount,
  ipCount,
}: ConnectionSnapshotPayload): string {
  const rows = lodash.sortBy(groups, ['subscription', 'ip']);
  const pendingRate = (group: ConnectionGroup, value: number) =>
    group.sampled === 0
      ? 'collecting'
      : `${formatRate(value)}${group.sampled < group.tunnels ? ` (+${group.tunnels - group.sampled} pending)` : ''}`;
  const interval = protocols[0]?.intervalSeconds;
  return lodash.join(
    [
      `Gateway connection snapshot (sample: ${interval == null ? 'collecting' : `${interval.toFixed(2)}s`})`,
      `Connected: ${subscriptionCount} subscriptions | ${ipCount} client IPs | ${lodash.sumBy(rows, 'tunnels')} tunnels`,
      rows.length
        ? table(
            ['Subscription', 'Client IP', 'Protocols', 'Tunnels', 'Upload', 'Download'],
            lodash.map(rows, (group) => [
              group.subscription,
              group.ip,
              lodash.join(lodash.sortBy(Array.from(group.protocols)), ', '),
              String(group.tunnels),
              pendingRate(group, group.upload),
              pendingRate(group, group.download),
            ]),
          )
        : 'No clients connected.',
      'Protocol totals (including traffic from connections closed during this interval):',
      table(
        ['Protocol', 'Tunnels', 'Upload', 'Download'],
        lodash.map(protocols, (row) => [
          row.protocol,
          String(row.tunnels),
          formatRate(row.uploadBytesPerSecond),
          formatRate(row.downloadBytesPerSecond),
        ]),
      ),
      '',
    ],
    '\n',
  );
}
