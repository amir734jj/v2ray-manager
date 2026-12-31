import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import createError from 'http-errors';
import lodash from 'lodash';
import { SYNC_STATUS, type SyncStatus } from '../../shared';

const publicFields = ['id', 'name', 'maxConcurrentIps', 'enabled', 'syncStatus', 'syncError', 'createdAt'] as const;

export type PublicConnection = {
  id: string;
  name: string;
  maxConcurrentIps: number;
  enabled: boolean;
  syncStatus: SyncStatus;
  syncError: string | null;
  createdAt: Date;
};

export type ConnectionRow = PublicConnection & {
  credential: string;
  subscriptionTokenHash: string;
  subscriptionToken: string | null;
};

export type ConnectionListRow = PublicConnection & { subscriptionToken: string | null };

export type ConnectionCreateValues = Pick<
  ConnectionRow,
  | 'id'
  | 'name'
  | 'maxConcurrentIps'
  | 'credential'
  | 'subscriptionTokenHash'
  | 'subscriptionToken'
  | 'enabled'
  | 'syncStatus'
>;

export type ConnectionUpdateValues = Partial<
  Pick<
    ConnectionRow,
    | 'name'
    | 'maxConcurrentIps'
    | 'credential'
    | 'subscriptionTokenHash'
    | 'subscriptionToken'
    | 'enabled'
    | 'syncStatus'
    | 'syncError'
  >
>;

export function publicConnection(row: PublicConnection): PublicConnection {
  return {
    id: row.id,
    name: row.name,
    maxConcurrentIps: row.maxConcurrentIps,
    enabled: row.enabled,
    syncStatus: row.syncStatus,
    syncError: row.syncError,
    createdAt: row.createdAt,
  };
}

class TunnelConnection extends Model<InferAttributes<TunnelConnection>, InferCreationAttributes<TunnelConnection>> {
  declare id: CreationOptional<string>;

  declare name: string;

  declare maxConcurrentIps: CreationOptional<number>;

  declare credential: string;

  declare subscriptionTokenHash: string;

  declare subscriptionToken: string | null;

  declare enabled: CreationOptional<boolean>;

  declare syncStatus: CreationOptional<SyncStatus>;

  declare syncError: string | null;

  declare createdAt: CreationOptional<Date>;

  declare updatedAt: CreationOptional<Date>;
}

export async function initializeTunnelConnections(database: Sequelize) {
  TunnelConnection.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      name: { type: DataTypes.STRING(128), allowNull: false },
      maxConcurrentIps: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      credential: { type: DataTypes.UUID, allowNull: false, unique: true },
      subscriptionTokenHash: { type: DataTypes.STRING(64), allowNull: false, unique: true },
      subscriptionToken: { type: DataTypes.STRING(64), allowNull: true },
      enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      syncStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: SYNC_STATUS.PENDING },
      syncError: { type: DataTypes.STRING(256), allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false },
    },
    { sequelize: database, tableName: 'gateway_tunnel_connections' },
  );
  await TunnelConnection.sync();

  return {
    all: (): Promise<TunnelConnection[]> => TunnelConnection.findAll(),
    list: (): Promise<ConnectionListRow[]> =>
      TunnelConnection.findAll({
        attributes: [...publicFields, 'subscriptionToken'],
        order: [['createdAt', 'ASC']],
        raw: true,
      }) as unknown as Promise<ConnectionListRow[]>,
    findById: (id: string): Promise<TunnelConnection | null> => TunnelConnection.findByPk(id),
    findByCredential: (credential: string): Promise<TunnelConnection | null> =>
      TunnelConnection.findOne({ where: { credential } }),
    findBySubscriptionTokenHash: (subscriptionTokenHash: string): Promise<TunnelConnection | null> =>
      TunnelConnection.findOne({ where: { subscriptionTokenHash } }),
    update: (connection: TunnelConnection, values: ConnectionUpdateValues): Promise<TunnelConnection> =>
      connection.update(values),
    remove: (connection: TunnelConnection): Promise<void> => connection.destroy(),
    async create(values: ConnectionCreateValues): Promise<TunnelConnection> {
      try {
        return await TunnelConnection.create(values);
      } catch (error) {
        if (lodash.isError(error) && error.name === 'SequelizeUniqueConstraintError') {
          throw createError(409, 'Subscription credentials already exist; retry creation');
        }
        throw error;
      }
    },
  };
}
