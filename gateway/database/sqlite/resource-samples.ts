import { DataTypes, Model, Op, type InferAttributes, type InferCreationAttributes, type Sequelize } from 'sequelize';
import createError from 'http-errors';
import lodash from 'lodash';
import { DateTime } from 'luxon';

import type { ResourceHistoryResult, ResourcePoint, ResourceSample } from './index.ts';
import { RESOURCE_RANGE, type ResourceRange } from '../../shared';

export type { ResourceRange };

export const RESOURCE_RANGES = {
  [RESOURCE_RANGE.M5]: 5 * 60 * 1000,
  [RESOURCE_RANGE.M15]: 15 * 60 * 1000,
  [RESOURCE_RANGE.H1]: 60 * 60 * 1000,
  [RESOURCE_RANGE.H6]: 6 * 60 * 60 * 1000,
  [RESOURCE_RANGE.H24]: 24 * 60 * 60 * 1000,
};

const RETENTION_MS = RESOURCE_RANGES[RESOURCE_RANGE.H24];
const BUCKETS = 300;
const READ_BATCH = 256;
const REQUIRED_METRICS = ['cpuPercent', 'rssBytes', 'heapUsedBytes', 'heapTotalBytes'] as const;
const OPTIONAL_METRICS = [
  'uploadBytesPerSecond',
  'downloadBytesPerSecond',
  'openClientSockets',
  'connectionAttempts',
  'proxyFailures',
] as const;
const METRICS = [...REQUIRED_METRICS, ...OPTIONAL_METRICS];
type ResourceMetric = (typeof METRICS)[number];

type SeriesBucket = { min: ResourcePoint; max: ResourcePoint };
type MetricSeries = {
  min: number | null;
  max: number | null;
  count: number;
  buckets: Map<number, SeriesBucket>;
};
type MetricSeriesMap = Record<ResourceMetric, MetricSeries>;

function createSeries(): MetricSeriesMap {
  const series = {} as MetricSeriesMap;
  for (const metric of METRICS) {
    series[metric] = { min: null, max: null, count: 0, buckets: new Map() };
  }
  return series;
}

function validateSample(sample: ResourceSample | null | undefined): asserts sample is ResourceSample {
  if (!lodash.isObject(sample) || !lodash.isSafeInteger(sample.timestamp) || sample.timestamp < 0) {
    throw new Error('Invalid resource history timestamp');
  }
  for (const metric of REQUIRED_METRICS) {
    if (!lodash.isFinite(sample[metric])) throw new Error(`Invalid resource history value for ${metric}`);
  }
  for (const metric of OPTIONAL_METRICS) {
    const value = sample[metric];
    if (!lodash.isUndefined(value) && !lodash.isFinite(value)) {
      throw new Error(`Invalid resource history value for ${metric}`);
    }
  }
}

function addToSeries(series: MetricSeriesMap, sample: ResourceSample, start: number, duration: number) {
  validateSample(sample);
  const bucketIndex = lodash.clamp(Math.floor(((sample.timestamp - start) / duration) * BUCKETS), 0, BUCKETS - 1);
  for (const metric of METRICS) {
    const value = sample[metric];
    if (value !== undefined) {
      const state = series[metric];
      state.count += 1;
      state.min = state.min === null ? value : Math.min(state.min, value);
      state.max = state.max === null ? value : Math.max(state.max, value);
      const point: ResourcePoint = { timestamp: sample.timestamp, value };
      const bucket = state.buckets.get(bucketIndex);
      if (!bucket) state.buckets.set(bucketIndex, { min: point, max: point });
      else {
        if (value < bucket.min.value) bucket.min = point;
        if (value > bucket.max.value) bucket.max = point;
      }
    }
  }
}

function finishSeries(series: MetricSeriesMap): ResourceHistoryResult['series'] {
  const result: ResourceHistoryResult['series'] = {};
  for (const metric of METRICS) {
    const { min, max, count, buckets } = series[metric];
    const points = lodash.flatMap(Array.from(buckets.values()), (bucket) => {
      if (bucket.min.timestamp === bucket.max.timestamp) return [bucket.min];
      return lodash.sortBy([bucket.min, bucket.max], (point) => point.timestamp);
    });
    result[metric] = {
      min,
      max,
      count,
      points,
    };
  }
  return result;
}

class ResourceSampleRow extends Model<InferAttributes<ResourceSampleRow>, InferCreationAttributes<ResourceSampleRow>> {
  declare timestamp: number;

  declare sample: ResourceSample;
}

export async function createResourceSamples(
  database: Sequelize,
  clock: () => number = () => DateTime.now().toMillis(),
) {
  ResourceSampleRow.init(
    {
      timestamp: { type: DataTypes.BIGINT, primaryKey: true },
      sample: { type: DataTypes.JSON, allowNull: false },
    },
    { sequelize: database, tableName: 'gateway_resource_samples', timestamps: false },
  );
  await ResourceSampleRow.sync();
  let lastPrunedAt = -Infinity;

  async function pruneExpired() {
    const now = clock();
    if (now - lastPrunedAt < 60000) return;
    await ResourceSampleRow.destroy({
      where: { timestamp: { [Op.lt]: now - RETENTION_MS } },
    });
    lastPrunedAt = now;
  }

  async function record(sample: ResourceSample) {
    validateSample(sample);
    await ResourceSampleRow.upsert({ timestamp: sample.timestamp, sample });
    await pruneExpired();
  }

  async function read(range: string): Promise<ResourceHistoryResult> {
    if (!lodash.isString(range) || !Object.hasOwn(RESOURCE_RANGES, range)) {
      throw createError(400, 'Invalid resource history range');
    }
    const duration = RESOURCE_RANGES[range as ResourceRange];
    const end = clock();
    const start = end - duration;
    const series = createSeries();
    let count = 0;
    let after = start - 1;
    for (;;) {
      const rows = await ResourceSampleRow.findAll({
        attributes: ['timestamp', 'sample'],
        where: { timestamp: { [Op.gt]: after, [Op.lte]: end } },
        order: [['timestamp', 'ASC']],
        limit: READ_BATCH,
      });
      for (const row of rows) {
        addToSeries(series, row.sample, start, duration);
        count += 1;
      }
      if (rows.length < READ_BATCH) break;
      const last = rows[rows.length - 1];
      after = Number(last.timestamp);
    }
    return {
      start,
      end,
      count,
      series: finishSeries(series),
    };
  }

  await pruneExpired();
  return { record, read, pruneExpired };
}
