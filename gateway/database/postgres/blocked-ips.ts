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
  type Sequelize,
} from 'sequelize';
import createError from 'http-errors';
import lodash from 'lodash';
import { normalizeIp, originalErrorCode } from '../../services';

export const MAX_BLOCKED_IPS = 1000;

type BlockedIpRow = { ip: string };

class BlockedIp extends Model<InferAttributes<BlockedIp>, InferCreationAttributes<BlockedIp>> {
  declare ip: string;
}

type BlocklistState = {
  database: Sequelize;
  BlockedIp: typeof BlockedIp;
  blocked: Set<string>;
  busy: boolean;
};

type TableName = Parameters<ReturnType<Sequelize['getQueryInterface']>['addConstraint']>[0];
type SyncLogging = boolean | ((sql: string, timing?: number) => void);
type ConstraintQueryInterface = ReturnType<Sequelize['getQueryInterface']> & {
  showConstraint(
    tableName: TableName,
    constraintName: string,
    options?: { transaction?: Transaction; logging?: SyncLogging },
  ): Promise<{ constraintName?: string }[] | undefined>;
};

function decodeBlockedIps(rows: readonly BlockedIpRow[]): Set<string> {
  if (rows.length > MAX_BLOCKED_IPS) throw new RangeError(`Blocklist is limited to ${MAX_BLOCKED_IPS} IPs`);
  const addresses = new Set(lodash.map(rows, (row) => normalizeIp(row.ip)));
  if (addresses.size !== rows.length) throw new Error('Database contains equivalent duplicate IP addresses');
  return addresses;
}

async function loadBlockedIps(BlockedIpModel: typeof BlockedIp, transaction?: Transaction): Promise<Set<string>> {
  const rows = (await BlockedIpModel.findAll({
    attributes: ['ip'],
    limit: MAX_BLOCKED_IPS + 1,
    raw: true,
    transaction,
  })) as unknown as BlockedIpRow[];
  return decodeBlockedIps(rows);
}

async function changeBlockedIp(state: BlocklistState, value: unknown, adding: boolean): Promise<string> {
  const ip = normalizeIp(value);
  if (state.busy) throw createError(409, 'Another blocklist update is in progress; retry shortly');
  state.busy = true;
  try {
    const next = await state.database.transaction(
      { isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE },
      async (transaction) => {
        const addresses = await loadBlockedIps(state.BlockedIp, transaction);
        if (adding) {
          if (!addresses.has(ip) && addresses.size >= MAX_BLOCKED_IPS) {
            throw new RangeError(`Blocklist is limited to ${MAX_BLOCKED_IPS} IPs`);
          }
          if (!addresses.has(ip)) await state.BlockedIp.create({ ip }, { transaction });
          addresses.add(ip);
        } else {
          await state.BlockedIp.destroy({ where: { ip }, transaction });
          addresses.delete(ip);
        }
        return addresses;
      },
    );
    state.blocked = next;
    return ip;
  } catch (error) {
    if (originalErrorCode(error) === '40001') {
      throw createError(409, new Error('Another blocklist update conflicted; retry shortly', { cause: error }));
    }
    throw error;
  } finally {
    state.busy = false;
  }
}

export async function createBlocklist(database: Sequelize) {
  BlockedIp.init(
    {
      ip: { type: DataTypes.INET, primaryKey: true },
    },
    {
      sequelize: database,
      tableName: 'gateway_ip_blocklist',
      timestamps: false,
      hooks: {
        async afterSync(options) {
          const queryInterface = database.getQueryInterface() as ConstraintQueryInterface;
          const table = BlockedIp.getTableName();
          const name = 'gateway_ip_blocklist_host_check';
          const queryOptions = {
            transaction: (options as { transaction?: Transaction }).transaction,
            logging: options.logging as SyncLogging,
          };
          const constraints = await queryInterface.showConstraint(table, name, queryOptions);
          if (!lodash.isArray(constraints)) throw new TypeError('Invalid blocklist constraints');
          if (lodash.some(constraints, (constraint) => constraint.constraintName === name)) return;
          await queryInterface.addConstraint(table, {
            ...queryOptions,
            fields: ['ip'],
            type: 'check',
            name,
            where: {
              [Op.or]: [
                { [Op.and]: [where(fn('family', col('ip')), 4), where(fn('masklen', col('ip')), 32)] },
                { [Op.and]: [where(fn('family', col('ip')), 6), where(fn('masklen', col('ip')), 128)] },
              ],
            },
          });
        },
      },
    },
  );
  await BlockedIp.sync();
  const state: BlocklistState = {
    database,
    BlockedIp,
    blocked: await loadBlockedIps(BlockedIp),
    busy: false,
  };

  return {
    list: (): string[] => lodash.sortBy(Array.from(state.blocked)),
    has: (value: unknown): boolean => state.blocked.has(normalizeIp(value)),
    block: (value: unknown): Promise<string> => changeBlockedIp(state, value, true),
    unblock: (value: unknown): Promise<string> => changeBlockedIp(state, value, false),
  };
}
