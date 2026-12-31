import { DataTypes, Op, Transaction } from 'sequelize';
import createError from 'http-errors';
import lodash from 'lodash';

const counterFields = [
  ['uploadBytes', 'rawUploadBytes'],
  ['downloadBytes', 'rawDownloadBytes'],
];
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const bytePattern = /^(0|[1-9][0-9]*)$/;
const HOUR_MS = 60 * 60 * 1000;
const BUCKET_MS = 10 * 60 * 1000;
const ranges = {
  '6h': 6,
  '24h': 24,
  '7d': 7 * 24,
  '30d': 30 * 24,
};
const WRITE_BATCH = 200;
export const trafficBucketStart = (timestamp) => Math.floor(timestamp / BUCKET_MS) * BUCKET_MS;

function validateCounters(counters) {
  for (const [field] of counterFields) {
    if (counters[field] !== undefined && (typeof counters[field] !== 'string' || !bytePattern.test(counters[field]))) {
      throw new Error('Invalid V2Ray traffic counter');
    }
  }
}

function validateWindow(window) {
  if (!window || !Number.isSafeInteger(window.min) || !Number.isSafeInteger(window.max) || window.min > window.max) {
    throw new Error('Invalid V2Ray start-time window');
  }
}

function validateState(state) {
  if (
    state?.version !== 1 ||
    typeof state.sampledAt !== 'string' ||
    !Number.isFinite(Date.parse(state.sampledAt)) ||
    !Number.isInteger(state.uptimeSeconds) ||
    state.uptimeSeconds < 0 ||
    !state.connections ||
    typeof state.connections !== 'object' ||
    Array.isArray(state.connections)
  ) {
    throw new Error('Invalid persisted subscription traffic state');
  }
  validateWindow(state.bootWindow);
  for (const [id, counters] of lodash.toPairs(state.connections)) {
    if (!uuidPattern.test(id) || !counters) throw new Error('Invalid persisted subscription traffic entry');
    for (const [field, rawField] of counterFields) {
      for (const value of [counters[field], counters[rawField]]) {
        if (typeof value !== 'string' || !bytePattern.test(value)) throw new Error('Invalid persisted traffic counter');
      }
    }
  }
}

export async function createTrafficUsage(database, clock = Date.now) {
  const Checkpoint = database.define(
    'TrafficCheckpoint',
    {
      id: { type: DataTypes.STRING(16), primaryKey: true },
      value: { type: DataTypes.JSON, allowNull: false },
    },
    { tableName: 'gateway_traffic_checkpoints', timestamps: false },
  );
  await Checkpoint.sync();
  const Hourly = database.define(
    'SubscriptionTrafficHour',
    {
      connectionId: { type: DataTypes.UUID, primaryKey: true },
      hour: { type: DataTypes.BIGINT, primaryKey: true },
      uploadBytes: { type: DataTypes.TEXT, allowNull: false },
      downloadBytes: { type: DataTypes.TEXT, allowNull: false },
    },
    { tableName: 'gateway_subscription_traffic_hours', timestamps: false, indexes: [{ fields: ['hour'] }] },
  );
  await Hourly.sync();

  async function readState(transaction) {
    const row = await Checkpoint.findByPk('state', { transaction });
    const saved = row?.value;
    if (saved !== undefined) validateState(saved);
    return saved;
  }

  let state = await readState();
  let lastPrunedBucket = null;

  function snapshot() {
    return {
      sampledAt: state?.sampledAt ?? null,
      uptimeSeconds: state?.uptimeSeconds ?? null,
      counters: new Map(
        lodash.map(lodash.toPairs(state?.connections ?? {}), ([id, counters]) => [
          id,
          lodash.fromPairs(lodash.map(counterFields, ([field]) => [field, counters[field]])),
        ]),
      ),
    };
  }

  async function update(transform, cleanup) {
    const next = await database.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
      const current = await readState(transaction);
      // Idle samples refine boot timing without writing counters.
      const latest =
        state &&
        current &&
        Date.parse(state.sampledAt) > Date.parse(current.sampledAt) &&
        lodash.isEqual(state.connections, current.connections)
          ? state
          : current;
      const updated = transform(latest);
      if (updated !== undefined) {
        validateState(updated);
        await Checkpoint.upsert({ id: 'state', value: updated }, { transaction });
      }
      if (cleanup) await cleanup(transaction);
      if (updated === undefined) return latest;
      return updated;
    });
    state = next;
    return snapshot();
  }

  async function prune(bucket, transaction) {
    if (lastPrunedBucket === bucket) return;
    await Hourly.destroy({ where: { hour: { [Op.lt]: bucket + BUCKET_MS - ranges['30d'] * HOUR_MS } }, transaction });
  }

  return {
    snapshot,
    async record(sample, counters, ids, resetId) {
      validateWindow(sample.bootWindow);
      if (
        typeof sample.sampledAt !== 'string' ||
        !Number.isFinite(Date.parse(sample.sampledAt)) ||
        !Number.isInteger(sample.uptimeSeconds) ||
        sample.uptimeSeconds < 0
      )
        throw new Error('Invalid V2Ray traffic sample');
      if (!Array.isArray(ids) || ids.some((id) => !uuidPattern.test(id)) || new Set(ids).size !== ids.length) {
        throw new Error('Invalid V2Ray traffic subscription IDs');
      }
      for (const [id, values] of counters) {
        if (!uuidPattern.test(id)) throw new Error('Invalid V2Ray traffic subscription ID');
        validateCounters(values);
      }
      if (resetId !== undefined && !ids.includes(resetId)) {
        throw new Error('Cannot reset traffic for an unknown subscription');
      }
      const bucket = trafficBucketStart(Date.parse(sample.sampledAt));
      const transform = (currentState) => {
        if (currentState && Date.parse(sample.sampledAt) < Date.parse(currentState.sampledAt)) {
          throw new Error('Out-of-order V2Ray traffic sample; retry collection');
        }
        const sameBoot =
          currentState &&
          sample.uptimeSeconds >= currentState.uptimeSeconds &&
          sample.bootWindow.min <= currentState.bootWindow.max &&
          sample.bootWindow.max >= currentState.bootWindow.min;
        const connections = {};
        const deltas = new Map();
        for (const id of ids) {
          const previous = currentState?.connections[id];
          const current = counters.get(id);
          const next = {};
          const usage = {};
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
          deltas.set(id, usage);
        }
        const updated = {
          version: 1,
          sampledAt: sample.sampledAt,
          uptimeSeconds: sample.uptimeSeconds,
          bootWindow: sameBoot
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
        trafficBucketStart(Date.parse(state.sampledAt)) === bucket &&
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
          Date.parse(state.sampledAt) > Date.parse(current.sampledAt) &&
          lodash.isEqual(state.connections, current.connections)
            ? state
            : current;
        const { updated, deltas } = transform(latest);
        validateState(updated);
        const changed = !latest || !lodash.isEqual(latest.connections, updated.connections);
        if (changed || trafficBucketStart(Date.parse(latest.sampledAt)) !== bucket) {
          await Checkpoint.upsert({ id: 'state', value: updated }, { transaction });
        }
        const removed = Object.keys(latest?.connections ?? {}).filter((id) => !ids.includes(id));
        for (const batch of lodash.chunk(removed, WRITE_BATCH)) {
          await Hourly.destroy({ where: { connectionId: { [Op.in]: batch } }, transaction });
        }
        const existing = new Map();
        const needsRow = ids.filter((id) => {
          const usage = deltas.get(id);
          return (
            usage.uploadBytes !== 0n ||
            usage.downloadBytes !== 0n ||
            !latest?.connections[id] ||
            lastPrunedBucket !== bucket ||
            trafficBucketStart(Date.parse(latest.sampledAt)) !== bucket
          );
        });
        for (const batch of lodash.chunk(needsRow, WRITE_BATCH)) {
          const rows = await Hourly.findAll({
            where: { connectionId: { [Op.in]: batch }, hour: bucket },
            transaction,
            raw: true,
          });
          for (const row of rows) existing.set(row.connectionId, row);
        }
        const writes = [];
        for (const connectionId of needsRow) {
          const usage = deltas.get(connectionId);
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
          await Hourly.bulkCreate(batch, { updateOnDuplicate: ['uploadBytes', 'downloadBytes'], transaction });
        }
        await prune(bucket, transaction);
        return updated;
      });
      state = saved;
      lastPrunedBucket = bucket;
      return snapshot();
    },
    async remove(id) {
      return update(
        (current) => {
          if (!current || !Object.hasOwn(current.connections, id)) return undefined;
          const connections = { ...current.connections };
          delete connections[id];
          return { ...current, connections };
        },
        (transaction) => Hourly.destroy({ where: { connectionId: id }, transaction }),
      );
    },
    async history(ids, range = '30d', { breakdown = false } = {}) {
      if (typeof range !== 'string' || !Object.hasOwn(ranges, range))
        throw createError(400, 'Invalid subscription traffic history range');
      const duration = ranges[range] * HOUR_MS;
      const end = trafficBucketStart(clock()) + BUCKET_MS;
      const start = end - duration;
      const rows = await Hourly.findAll({
        attributes: ['connectionId', 'hour', 'uploadBytes', 'downloadBytes'],
        where: { connectionId: { [Op.in]: ids }, hour: { [Op.gte]: start, [Op.lt]: end } },
        raw: true,
      });
      const saved = new Map();
      const byConnection = new Map();
      for (const row of rows) {
        const timestamp = Number(row.hour);
        const totals = saved.get(timestamp) ?? { uploadBytes: 0n, downloadBytes: 0n };
        totals.uploadBytes += BigInt(row.uploadBytes);
        totals.downloadBytes += BigInt(row.downloadBytes);
        saved.set(timestamp, totals);
        if (breakdown) {
          if (!byConnection.has(row.connectionId)) byConnection.set(row.connectionId, new Map());
          byConnection.get(row.connectionId).set(timestamp, row);
        }
      }
      const points = Array.from({ length: duration / BUCKET_MS }, (_, index) => {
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
      const subscriptions = ids.map((id) => {
        const buckets = byConnection.get(id);
        return {
          id,
          uploadBytes: points.map((point) => buckets?.get(point.timestamp)?.uploadBytes ?? null),
          downloadBytes: points.map((point) => buckets?.get(point.timestamp)?.downloadBytes ?? null),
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
