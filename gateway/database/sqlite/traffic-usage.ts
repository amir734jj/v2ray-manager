/* eslint-disable max-classes-per-file */
import {
  DataTypes,
  Model,
  Op,
  Transaction,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import createError from 'http-errors';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import { TRAFFIC_HISTORY_RANGE, type TrafficHistoryRange } from '../../shared';
import { isUuid } from '../../schema';
import type {
  TrafficCounterValue,
  TrafficHistoryPoint,
  TrafficHistoryResult,
  TrafficSample,
  TrafficSnapshot,
} from './index.ts';

const counterFields: [CounterField, RawCounterField][] = [
  ['uploadBytes', 'rawUploadBytes'],
  ['downloadBytes', 'rawDownloadBytes'],
];
type CounterField = 'uploadBytes' | 'downloadBytes';
type RawCounterField = 'rawUploadBytes' | 'rawDownloadBytes';
type CounterDelta = { uploadBytes: bigint; downloadBytes: bigint };
type TrafficStateConnection = CounterDeltaStrings;
type CounterDeltaStrings = Record<CounterField | RawCounterField, string>;
type TrafficState = {
  version: 1;
  sampledAt: string;
  uptimeSeconds: number;
  bootWindow: { min: number; max: number };
  connections: Record<string, TrafficStateConnection>;
};

const bytePattern = /^(0|[1-9][0-9]*)$/;
const BUCKET_MINUTES = 10;
const BUCKET_MS = BUCKET_MINUTES * 60 * 1000;
const ranges: Record<TrafficHistoryRange, number> = {
  [TRAFFIC_HISTORY_RANGE.H6]: 6,
  [TRAFFIC_HISTORY_RANGE.H24]: 24,
  [TRAFFIC_HISTORY_RANGE.D7]: 7 * 24,
  [TRAFFIC_HISTORY_RANGE.D30]: 30 * 24,
};
const WRITE_BATCH = 200;
export const trafficBucketStart = (timestamp: number): number => {
  const date = DateTime.fromMillis(timestamp, { zone: 'utc' });
  return date
    .startOf('hour')
    .plus({ minutes: Math.floor(date.minute / BUCKET_MINUTES) * BUCKET_MINUTES })
    .toMillis();
};

function validateCounters(counters: TrafficCounterValue) {
  for (const [field] of counterFields) {
    if (counters[field] !== undefined && (!lodash.isString(counters[field]) || !bytePattern.test(counters[field]))) {
      throw new Error('Invalid V2Ray traffic counter');
    }
  }
}

function validateWindow(window: unknown): asserts window is { min: number; max: number } {
  if (!lodash.isObject(window)) throw new Error('Invalid V2Ray start-time window');
  const { min, max } = window as { min?: unknown; max?: unknown };
  if (
    !lodash.isNumber(min) ||
    !lodash.isSafeInteger(min) ||
    !lodash.isNumber(max) ||
    !lodash.isSafeInteger(max) ||
    min > max
  ) {
    throw new Error('Invalid V2Ray start-time window');
  }
}

function validateState(state: unknown): asserts state is TrafficState {
  if (!lodash.isObject(state)) throw new Error('Invalid persisted subscription traffic state');
  const candidate = state as {
    version?: unknown;
    sampledAt?: unknown;
    uptimeSeconds?: unknown;
    bootWindow?: unknown;
    connections?: unknown;
  };
  if (
    candidate.version !== 1 ||
    !lodash.isString(candidate.sampledAt) ||
    !DateTime.fromISO(candidate.sampledAt).isValid ||
    !lodash.isNumber(candidate.uptimeSeconds) ||
    !lodash.isInteger(candidate.uptimeSeconds) ||
    candidate.uptimeSeconds < 0 ||
    !lodash.isObject(candidate.connections) ||
    lodash.isArray(candidate.connections)
  ) {
    throw new Error('Invalid persisted subscription traffic state');
  }
  validateWindow(candidate.bootWindow);
  for (const [id, counters] of Object.entries(candidate.connections as Record<string, unknown>)) {
    if (!isUuid(id) || !lodash.isObject(counters)) {
      throw new Error('Invalid persisted subscription traffic entry');
    }
    const entry = counters as Record<string, unknown>;
    for (const [field, rawField] of counterFields) {
      for (const value of [entry[field], entry[rawField]]) {
        if (!lodash.isString(value) || !bytePattern.test(value)) throw new Error('Invalid persisted traffic counter');
      }
    }
  }
}

class TrafficCheckpoint extends Model<InferAttributes<TrafficCheckpoint>, InferCreationAttributes<TrafficCheckpoint>> {
  declare id: string;

  declare value: TrafficState;
}

class SubscriptionTrafficHour extends Model<
  InferAttributes<SubscriptionTrafficHour>,
  InferCreationAttributes<SubscriptionTrafficHour>
> {
  declare connectionId: string;

  declare hour: number;

  declare uploadBytes: string;

  declare downloadBytes: string;
}

type TrafficHourHistoryRow = {
  connectionId: string;
  hour: number | string | bigint;
  uploadBytes: string;
  downloadBytes: string;
};

export async function createTrafficUsage(database: Sequelize, clock: () => number = () => DateTime.now().toMillis()) {
  TrafficCheckpoint.init(
    {
      id: { type: DataTypes.STRING(16), primaryKey: true },
      value: { type: DataTypes.JSON, allowNull: false },
    },
    { sequelize: database, tableName: 'gateway_traffic_checkpoints', timestamps: false },
  );
  await TrafficCheckpoint.sync();
  SubscriptionTrafficHour.init(
    {
      connectionId: { type: DataTypes.UUID, primaryKey: true },
      hour: { type: DataTypes.BIGINT, primaryKey: true },
      uploadBytes: { type: DataTypes.TEXT, allowNull: false },
      downloadBytes: { type: DataTypes.TEXT, allowNull: false },
    },
    {
      sequelize: database,
      tableName: 'gateway_subscription_traffic_hours',
      timestamps: false,
      indexes: [{ fields: ['hour'] }],
    },
  );
  await SubscriptionTrafficHour.sync();

  async function readState(transaction?: Transaction): Promise<TrafficState | undefined> {
    const row = await TrafficCheckpoint.findByPk('state', { transaction });
    const saved: unknown = row?.value;
    if (saved !== undefined) validateState(saved);
    return saved;
  }

  let state: TrafficState | undefined = await readState();
  let lastPrunedBucket: number | null = null;

  function snapshot(): TrafficSnapshot {
    const counters = new Map<string, { uploadBytes: string; downloadBytes: string }>();
    for (const [id, entry] of Object.entries(state?.connections ?? {})) {
      counters.set(id, { uploadBytes: entry.uploadBytes, downloadBytes: entry.downloadBytes });
    }
    return {
      sampledAt: state?.sampledAt ?? null,
      uptimeSeconds: state?.uptimeSeconds ?? null,
      counters,
    };
  }

  async function update(
    transform: (currentState: TrafficState | undefined) => TrafficState | undefined,
    cleanup?: (transaction: Transaction) => Promise<unknown>,
  ): Promise<TrafficSnapshot> {
    const next = await database.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
      const current = await readState(transaction);
      // Idle samples refine boot timing without writing counters.
      const latest =
        state &&
        current &&
        DateTime.fromISO(state.sampledAt).toMillis() > DateTime.fromISO(current.sampledAt).toMillis() &&
        lodash.isEqual(state.connections, current.connections)
          ? state
          : current;
      const updated = transform(latest);
      if (updated !== undefined) {
        validateState(updated);
        await TrafficCheckpoint.upsert({ id: 'state', value: updated }, { transaction });
      }
      if (cleanup) await cleanup(transaction);
      if (updated === undefined) return latest;
      return updated;
    });
    state = next;
    return snapshot();
  }

  async function prune(bucket: number, transaction: Transaction) {
    if (lastPrunedBucket === bucket) return;
    await SubscriptionTrafficHour.destroy({
      where: {
        hour: {
          [Op.lt]: DateTime.fromMillis(bucket + BUCKET_MS, { zone: 'utc' })
            .minus({ hours: ranges[TRAFFIC_HISTORY_RANGE.D30] })
            .toMillis(),
        },
      },
      transaction,
    });
  }

  return {
    snapshot,
    async record(
      sample: TrafficSample,
      counters: Map<string, TrafficCounterValue>,
      ids: string[],
      resetId?: string,
    ): Promise<TrafficSnapshot> {
      validateWindow(sample.bootWindow);
      if (
        !lodash.isString(sample.sampledAt) ||
        !DateTime.fromISO(sample.sampledAt).isValid ||
        !lodash.isInteger(sample.uptimeSeconds) ||
        sample.uptimeSeconds < 0
      )
        throw new Error('Invalid V2Ray traffic sample');
      if (!lodash.isArray(ids) || lodash.some(ids, (id) => !isUuid(id)) || lodash.uniq(ids).length !== ids.length) {
        throw new Error('Invalid V2Ray traffic subscription IDs');
      }
      for (const [id, values] of counters) {
        if (!isUuid(id)) throw new Error('Invalid V2Ray traffic subscription ID');
        validateCounters(values);
      }
      if (resetId !== undefined && !lodash.includes(ids, resetId)) {
        throw new Error('Cannot reset traffic for an unknown subscription');
      }
      const bucket = trafficBucketStart(DateTime.fromISO(sample.sampledAt).toMillis());
      const transform = (
        currentState: TrafficState | undefined,
      ): { updated: TrafficState; deltas: Record<string, CounterDelta> } => {
        if (
          currentState &&
          DateTime.fromISO(sample.sampledAt).toMillis() < DateTime.fromISO(currentState.sampledAt).toMillis()
        ) {
          throw new Error('Out-of-order V2Ray traffic sample; retry collection');
        }
        const sameBoot = Boolean(
          currentState &&
          sample.uptimeSeconds >= currentState.uptimeSeconds &&
          sample.bootWindow.min <= currentState.bootWindow.max &&
          sample.bootWindow.max >= currentState.bootWindow.min,
        );
        const connections: Record<string, TrafficStateConnection> = {};
        const deltas: Record<string, CounterDelta> = {};
        for (const id of ids) {
          const previous = currentState?.connections[id];
          const current = counters.get(id);
          const next: CounterDeltaStrings = {
            uploadBytes: '0',
            downloadBytes: '0',
            rawUploadBytes: '0',
            rawDownloadBytes: '0',
          };
          const usage: CounterDelta = { uploadBytes: 0n, downloadBytes: 0n };
          for (const [field, rawField] of counterFields) {
            const previousRaw = sameBoot ? BigInt(previous?.[rawField] ?? '0') : 0n;
            const raw = current?.[field] === undefined ? previousRaw : BigInt(current[field]);
            if (raw < 0n) throw new Error('V2Ray returned a negative traffic counter');
            const delta = raw >= previousRaw ? raw - previousRaw : raw;
            next[field] = id === resetId ? '0' : (BigInt(previous?.[field] ?? '0') + delta).toString();
            next[rawField] = raw.toString();
            usage[field] = delta;
          }
          connections[id] = next;
          deltas[id] = usage;
        }
        const updated: TrafficState = {
          version: 1,
          sampledAt: sample.sampledAt,
          uptimeSeconds: sample.uptimeSeconds,
          bootWindow:
            sameBoot && currentState
              ? {
                  min: Math.max(currentState.bootWindow.min, sample.bootWindow.min),
                  max: Math.min(currentState.bootWindow.max, sample.bootWindow.max),
                }
              : sample.bootWindow,
          connections,
        };
        return { updated, deltas };
      };
      const { updated: next } = transform(state);
      validateState(next);
      if (
        state &&
        sample.uptimeSeconds >= state.uptimeSeconds &&
        sample.bootWindow.min <= state.bootWindow.max &&
        sample.bootWindow.max >= state.bootWindow.min &&
        lodash.isEqual(state.connections, next.connections) &&
        trafficBucketStart(DateTime.fromISO(state.sampledAt).toMillis()) === bucket &&
        lastPrunedBucket === bucket
      ) {
        state = next;
        return snapshot();
      }
      const saved = await database.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
        const current = await readState(transaction);
        const latest =
          state &&
          current &&
          DateTime.fromISO(state.sampledAt).toMillis() > DateTime.fromISO(current.sampledAt).toMillis() &&
          lodash.isEqual(state.connections, current.connections)
            ? state
            : current;
        const { updated, deltas } = transform(latest);
        validateState(updated);
        const latestBucket = latest ? trafficBucketStart(DateTime.fromISO(latest.sampledAt).toMillis()) : null;
        const changed = !latest || !lodash.isEqual(latest.connections, updated.connections);
        if (changed || latestBucket !== bucket) {
          await TrafficCheckpoint.upsert({ id: 'state', value: updated }, { transaction });
        }
        const removed = lodash.filter(Object.keys(latest?.connections ?? {}), (id) => !lodash.includes(ids, id));
        for (const batch of lodash.chunk(removed, WRITE_BATCH)) {
          await SubscriptionTrafficHour.destroy({ where: { connectionId: { [Op.in]: batch } }, transaction });
        }
        const existing = new Map<string, { uploadBytes: string; downloadBytes: string }>();
        const needsRow = lodash.filter(ids, (id) => {
          const usage = deltas[id];
          return (
            usage.uploadBytes !== 0n ||
            usage.downloadBytes !== 0n ||
            !latest?.connections[id] ||
            lastPrunedBucket !== bucket ||
            latestBucket !== bucket
          );
        });
        for (const batch of lodash.chunk(needsRow, WRITE_BATCH)) {
          const rows = (await SubscriptionTrafficHour.findAll({
            where: { connectionId: { [Op.in]: batch }, hour: bucket },
            transaction,
            raw: true,
          })) as unknown as TrafficHourHistoryRow[];
          for (const row of rows) existing.set(row.connectionId, row);
        }
        const writes = [];
        for (const connectionId of needsRow) {
          const usage = deltas[connectionId];
          const previous = existing.get(connectionId);
          if (!(previous && usage.uploadBytes === 0n && usage.downloadBytes === 0n)) {
            writes.push({
              connectionId,
              hour: bucket,
              uploadBytes: (BigInt(previous?.uploadBytes ?? '0') + usage.uploadBytes).toString(),
              downloadBytes: (BigInt(previous?.downloadBytes ?? '0') + usage.downloadBytes).toString(),
            });
          }
        }
        for (const batch of lodash.chunk(writes, WRITE_BATCH)) {
          await SubscriptionTrafficHour.bulkCreate(batch, {
            updateOnDuplicate: ['uploadBytes', 'downloadBytes'],
            transaction,
          });
        }
        await prune(bucket, transaction);
        return updated;
      });
      state = saved;
      lastPrunedBucket = bucket;
      return snapshot();
    },
    async remove(id: string): Promise<TrafficSnapshot> {
      return update(
        (current) => {
          if (!current || !Object.hasOwn(current.connections, id)) return undefined;
          const connections = { ...current.connections };
          delete connections[id];
          return { ...current, connections };
        },
        (transaction) => SubscriptionTrafficHour.destroy({ where: { connectionId: id }, transaction }),
      );
    },
    async history(
      ids: string[],
      range: string = TRAFFIC_HISTORY_RANGE.D30,
      { breakdown = false } = {},
    ): Promise<TrafficHistoryResult> {
      if (!lodash.isString(range) || !Object.hasOwn(ranges, range))
        throw createError(400, 'Invalid subscription traffic history range');
      const end = DateTime.fromMillis(trafficBucketStart(clock()), { zone: 'utc' })
        .plus({ minutes: BUCKET_MINUTES })
        .toMillis();
      const start = DateTime.fromMillis(end, { zone: 'utc' })
        .minus({ hours: ranges[range as TrafficHistoryRange] })
        .toMillis();
      const rows = (await SubscriptionTrafficHour.findAll({
        attributes: ['connectionId', 'hour', 'uploadBytes', 'downloadBytes'],
        where: { connectionId: { [Op.in]: ids }, hour: { [Op.gte]: start, [Op.lt]: end } },
        raw: true,
      })) as unknown as TrafficHourHistoryRow[];
      const saved = new Map<number, CounterDelta>();
      const byConnection = new Map<string, Map<number, TrafficHourHistoryRow>>();
      for (const row of rows) {
        const timestamp = Number(row.hour);
        const totals = saved.get(timestamp) ?? { uploadBytes: 0n, downloadBytes: 0n };
        totals.uploadBytes += BigInt(row.uploadBytes);
        totals.downloadBytes += BigInt(row.downloadBytes);
        saved.set(timestamp, totals);
        if (breakdown) {
          let buckets = byConnection.get(row.connectionId);
          if (!buckets) {
            buckets = new Map();
            byConnection.set(row.connectionId, buckets);
          }
          buckets.set(timestamp, row);
        }
      }
      const pointCount = Math.round(
        DateTime.fromMillis(end, { zone: 'utc' }).diff(DateTime.fromMillis(start, { zone: 'utc' }), 'minutes').minutes /
          BUCKET_MINUTES,
      );
      const points: TrafficHistoryPoint[] = lodash.times(pointCount, (index) => {
        const timestamp = start + index * BUCKET_MS;
        const row = saved.get(timestamp);
        return {
          timestamp,
          uploadBytes: row?.uploadBytes.toString() ?? '0',
          downloadBytes: row?.downloadBytes.toString() ?? '0',
          recorded: Boolean(row),
        };
      });
      if (!breakdown) {
        return {
          range,
          start,
          end,
          points,
        };
      }
      const subscriptions = lodash.map(ids, (id) => {
        const buckets = byConnection.get(id);
        return {
          id,
          uploadBytes: lodash.map(points, (point) => buckets?.get(point.timestamp)?.uploadBytes ?? null),
          downloadBytes: lodash.map(points, (point) => buckets?.get(point.timestamp)?.downloadBytes ?? null),
        };
      });
      return {
        range,
        start,
        end,
        points,
        subscriptions,
      };
    },
  };
}
