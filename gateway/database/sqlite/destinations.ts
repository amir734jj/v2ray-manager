/* eslint-disable max-classes-per-file */
import { setImmediate } from 'node:timers/promises';
import {
  col,
  DataTypes,
  fn,
  Model,
  Op,
  Transaction,
  where,
  type InferAttributes,
  type InferCreationAttributes,
  type CreationOptional,
  type Sequelize,
  type WhereOptions,
} from 'sequelize';
import lodash from 'lodash';
import createError from 'http-errors';
import { DateTime } from 'luxon';
import type {
  DestinationListEntry,
  DestinationObservation,
  DestinationRow,
  DestinationSearchOptions,
  DestinationSearchResult,
} from './index.ts';

const HOUR_MS = 60 * 60 * 1000;
const READ_BATCH = 500;
const WRITE_BATCH = 500;
const PRUNE_INTERVAL_MS = 60 * 1000;

class SubscriptionDestination extends Model<
  InferAttributes<SubscriptionDestination>,
  InferCreationAttributes<SubscriptionDestination>
> {
  declare connectionId: string;

  declare domain: string;

  declare lastSeen: number;
}

class DestinationSettings extends Model<
  InferAttributes<DestinationSettings>,
  InferCreationAttributes<DestinationSettings>
> {
  declare id: CreationOptional<number>;

  declare retentionHours: number;
}

export async function createDestinations(database: Sequelize, clock: () => number = () => DateTime.now().toMillis()) {
  SubscriptionDestination.init(
    {
      connectionId: { type: DataTypes.UUID, primaryKey: true },
      domain: { type: DataTypes.STRING(253), primaryKey: true },
      lastSeen: { type: DataTypes.BIGINT, allowNull: false },
    },
    {
      sequelize: database,
      tableName: 'gateway_subscription_destinations',
      timestamps: false,
      indexes: [{ fields: ['lastSeen'] }, { fields: ['connectionId', 'lastSeen'] }],
    },
  );
  await SubscriptionDestination.sync();
  DestinationSettings.init(
    {
      id: { type: DataTypes.INTEGER, primaryKey: true },
      retentionHours: { type: DataTypes.INTEGER, allowNull: false },
    },
    {
      sequelize: database,
      tableName: 'gateway_destination_settings',
      timestamps: false,
    },
  );
  await DestinationSettings.sync();
  const [settings] = await DestinationSettings.findOrCreate({ where: { id: 1 }, defaults: { retentionHours: 24 } });
  let { retentionHours } = settings;
  let lastPrunedAt = -Infinity;
  let previousIds: Set<string> | null = null;

  async function prune(filter: WhereOptions) {
    let count: number;
    do {
      count = await database.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
        const rows = (await SubscriptionDestination.findAll({
          attributes: ['connectionId', 'domain'],
          where: filter,
          limit: WRITE_BATCH,
          raw: true,
          transaction,
        })) as unknown as { connectionId: string; domain: string }[];
        if (rows.length) {
          await SubscriptionDestination.destroy({
            where: { [Op.or]: rows },
            transaction,
          });
        }
        return rows.length;
      });
      if (count === WRITE_BATCH) await setImmediate();
    } while (count === WRITE_BATCH);
  }

  async function listMany(ids: string[]): Promise<Map<string, DestinationListEntry[]>> {
    if (!lodash.isArray(ids)) throw new TypeError('Subscription IDs must be an array');
    const grouped = new Map<string, DestinationRow[]>(lodash.map(ids, (id): [string, DestinationRow[]] => [id, []]));
    const cutoff = clock() - retentionHours * HOUR_MS;
    // SQLite limits a compound SELECT to 500 branches.
    for (const batch of lodash.chunk(Array.from(grouped.keys()), READ_BATCH)) {
      const rows = (await SubscriptionDestination.findAll({
        attributes: ['connectionId', 'domain', 'lastSeen'],
        where: { lastSeen: { [Op.gt]: cutoff } },
        groupedLimit: { limit: 50, on: 'connectionId', values: batch },
        order: [
          ['lastSeen', 'DESC'],
          ['domain', 'ASC'],
        ],
        raw: true,
      })) as unknown as DestinationRow[];
      for (const row of rows) grouped.get(row.connectionId)?.push(row);
    }
    return new Map(
      lodash.map(Array.from(grouped), ([id, rows]: [string, DestinationRow[]]): [string, DestinationListEntry[]] => [
        id,
        lodash.map(
          lodash.orderBy(rows, [(row) => Number(row.lastSeen), 'domain'], ['desc', 'asc']),
          (row): DestinationListEntry => ({
            domain: row.domain,
            lastSeen: DateTime.fromMillis(Number(row.lastSeen), { zone: 'utc' }).toISO()!,
          }),
        ),
      ]),
    );
  }

  return {
    listMany,
    getRetentionHours(): number {
      return retentionHours;
    },
    async setRetentionHours(hours: unknown): Promise<void> {
      if (
        !lodash.isNumber(hours) ||
        !lodash.isSafeInteger(hours) ||
        hours < 1 ||
        !lodash.isSafeInteger(hours * HOUR_MS)
      ) {
        throw createError(
          400,
          'Domain retention must be a positive whole number of hours within the supported numeric range',
        );
      }
      await DestinationSettings.update({ retentionHours: hours }, { where: { id: 1 } });
      retentionHours = hours;
      lastPrunedAt = -Infinity;
    },
    async record(observations: DestinationObservation[], ids: string[]): Promise<void> {
      if (!lodash.isArray(observations) || !lodash.isArray(ids)) {
        throw new TypeError('Destination observations and subscription IDs must be arrays');
      }
      const activeIds = new Set(ids);
      const now = clock();
      const cutoff = now - retentionHours * HOUR_MS;
      const rows = lodash.filter(observations, (row) => activeIds.has(row.connectionId) && row.lastSeen > cutoff);
      for (const batch of lodash.chunk(rows, WRITE_BATCH)) {
        await database.transaction({ type: Transaction.TYPES.IMMEDIATE }, (transaction) =>
          SubscriptionDestination.bulkCreate(batch, { updateOnDuplicate: ['lastSeen'], transaction }),
        );
        await setImmediate();
      }
      if (now - lastPrunedAt >= PRUNE_INTERVAL_MS) {
        await prune({ lastSeen: { [Op.lte]: cutoff } });
        lastPrunedAt = now;
      }
      if (!previousIds || previousIds.size !== activeIds.size || lodash.some(ids, (id) => !previousIds?.has(id))) {
        await prune(ids.length ? { connectionId: { [Op.notIn]: ids } } : {});
        previousIds = activeIds;
      }
    },
    async list(id: string): Promise<DestinationListEntry[] | undefined> {
      return (await listMany([id])).get(id);
    },
    async search({ ids, matchingIds, query, after }: DestinationSearchOptions): Promise<DestinationSearchResult> {
      if (!lodash.isArray(ids) || !lodash.isArray(matchingIds)) {
        throw new TypeError('Destination search subscription IDs must be arrays');
      }
      if (!ids.length) return { rows: [], hasMore: false };
      const conditions: WhereOptions[] = [
        { connectionId: { [Op.in]: ids } },
        { lastSeen: { [Op.gt]: clock() - retentionHours * HOUR_MS } },
      ];
      if (query) {
        conditions.push({
          [Op.or]: [
            where(fn('instr', col('domain'), query), { [Op.gt]: 0 }),
            { connectionId: { [Op.in]: matchingIds } },
          ],
        });
      }
      if (after) {
        conditions.push(
          { lastSeen: { [Op.lte]: after.lastSeen } },
          {
            [Op.or]: [
              { lastSeen: { [Op.lt]: after.lastSeen } },
              { lastSeen: after.lastSeen, connectionId: { [Op.gt]: after.connectionId } },
              { lastSeen: after.lastSeen, connectionId: after.connectionId, domain: { [Op.gt]: after.domain } },
            ],
          },
        );
      }
      const rows = (await SubscriptionDestination.findAll({
        attributes: ['connectionId', 'domain', 'lastSeen'],
        where: { [Op.and]: conditions },
        order: [
          ['lastSeen', 'DESC'],
          ['connectionId', 'ASC'],
          ['domain', 'ASC'],
        ],
        limit: 51,
        raw: true,
      })) as unknown as DestinationRow[];
      return { rows: lodash.take(rows, 50), hasMore: rows.length > 50 };
    },
    async remove(id: string): Promise<void> {
      await SubscriptionDestination.destroy({ where: { connectionId: id } });
    },
  };
}
