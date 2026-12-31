import { DataTypes, Model, Op, type InferAttributes, type InferCreationAttributes, type Sequelize } from 'sequelize';
import lodash from 'lodash';
import { DateTime } from 'luxon';
import type { ActivityEntry, ActivityObservation } from './index.ts';

type ActivityRow = { id: string; lastTrafficAt: string | null; connectedSince: string | null };

class SubscriptionActivityRow extends Model<
  InferAttributes<SubscriptionActivityRow>,
  InferCreationAttributes<SubscriptionActivityRow>
> {
  declare id: string;

  declare lastTrafficAt: string | null;

  declare connectedSince: string | null;
}

export async function createSubscriptionActivity(database: Sequelize) {
  SubscriptionActivityRow.init(
    {
      id: { type: DataTypes.UUID, primaryKey: true },
      lastTrafficAt: { type: DataTypes.STRING(24), allowNull: true },
      connectedSince: { type: DataTypes.STRING(24), allowNull: true },
    },
    { sequelize: database, tableName: 'gateway_subscription_activity', timestamps: false },
  );
  await SubscriptionActivityRow.sync();
  const initialRows = (await SubscriptionActivityRow.findAll({ raw: true })) as unknown as ActivityRow[];
  let saved = new Map<string, ActivityRow>(lodash.map(initialRows, (row): [string, ActivityRow] => [row.id, row]));

  return {
    snapshot: (id: string): ActivityEntry | undefined => saved.get(id),
    entries: (): [string, ActivityRow][] => Array.from(saved),
    async record(observations: ActivityObservation[]): Promise<void> {
      if (!lodash.isArray(observations)) throw new TypeError('Subscription activity observations must be an array');
      const rows = lodash.map(observations, ({ id, lastTrafficAt, connectedSince }) => {
        const previous = saved.get(id);
        for (const value of [lastTrafficAt, connectedSince]) {
          if (value !== null && (!lodash.isString(value) || DateTime.fromISO(value).toUTC().toISO() !== value)) {
            throw new Error('Invalid subscription activity timestamp');
          }
        }
        return {
          id,
          lastTrafficAt: lastTrafficAt ?? previous?.lastTrafficAt ?? null,
          connectedSince: connectedSince ?? previous?.connectedSince ?? null,
        };
      });
      const next = new Map(lodash.map(rows, (row): [string, ActivityRow] => [row.id, row]));
      const changed = lodash.filter(rows, (row) => {
        const previous = saved.get(row.id);
        return (
          !previous || previous.lastTrafficAt !== row.lastTrafficAt || previous.connectedSince !== row.connectedSince
        );
      });
      const removed = lodash.filter(Array.from(saved.keys()), (id) => !next.has(id));
      if (!changed.length && !removed.length) return;
      await database.transaction(async (transaction) => {
        if (changed.length) {
          await SubscriptionActivityRow.bulkCreate(changed, {
            updateOnDuplicate: ['lastTrafficAt', 'connectedSince'],
            transaction,
          });
        }
        if (removed.length) {
          await SubscriptionActivityRow.destroy({ where: { id: { [Op.in]: removed } }, transaction });
        }
      });
      saved = next;
    },
    async remove(id: string): Promise<void> {
      await SubscriptionActivityRow.destroy({ where: { id } });
      saved.delete(id);
    },
  };
}
