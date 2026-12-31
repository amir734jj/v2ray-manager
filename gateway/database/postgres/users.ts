import {
  DataTypes,
  Model,
  Transaction,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import createError from 'http-errors';
import lodash from 'lodash';
import { originalErrorCode } from '../../services';

export type PublicUser = {
  id: string;
  username: string;
  active: boolean;
  admin: boolean;
  createdAt: Date;
};

export type UserRow = PublicUser & { passwordHash: string };

const publicFields = ['id', 'username', 'active', 'admin', 'createdAt'] as const;

export function publicUser(user: PublicUser): PublicUser {
  return {
    id: user.id,
    username: user.username,
    active: user.active,
    admin: user.admin,
    createdAt: user.createdAt,
  };
}

export class GatewayUser extends Model<InferAttributes<GatewayUser>, InferCreationAttributes<GatewayUser>> {
  declare id: CreationOptional<string>;

  declare username: string;

  declare passwordHash: string;

  declare active: CreationOptional<boolean>;

  declare admin: CreationOptional<boolean>;

  declare createdAt: CreationOptional<Date>;

  declare updatedAt: CreationOptional<Date>;
}

export async function initializeUsers(database: Sequelize) {
  GatewayUser.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      username: { type: DataTypes.STRING(64), allowNull: false, unique: true },
      passwordHash: { type: DataTypes.STRING(161), allowNull: false },
      active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      admin: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false },
    },
    { sequelize: database, tableName: 'gateway_users' },
  );
  await GatewayUser.sync();

  return {
    model: GatewayUser,
    findById: (id: string): Promise<GatewayUser | null> => GatewayUser.findByPk(id),
    findByUsername: (username: string): Promise<GatewayUser | null> => GatewayUser.findOne({ where: { username } }),
    list: (): Promise<PublicUser[]> =>
      GatewayUser.findAll({
        attributes: [...publicFields],
        order: [['createdAt', 'ASC']],
        raw: true,
      }) as unknown as Promise<PublicUser[]>,
    async register({ username, passwordHash }: { username: string; passwordHash: string }): Promise<GatewayUser> {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await database.transaction(
            { isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE },
            async (transaction) => {
              const first = (await GatewayUser.count({ transaction })) === 0;
              return GatewayUser.create(
                {
                  username,
                  passwordHash,
                  active: first,
                  admin: first,
                },
                { transaction },
              );
            },
          );
        } catch (error) {
          if (originalErrorCode(error) === '40001') {
            if (attempt >= 3) {
              throw createError(409, new Error('Concurrent registration conflict; please try again', { cause: error }));
            }
          } else {
            if (lodash.isError(error) && error.name === 'SequelizeUniqueConstraintError') {
              throw createError(409, 'Username is already registered');
            }
            throw error;
          }
        }
      }
    },
    async upgradePassword(id: string, previousHash: string, passwordHash: string): Promise<number> {
      const [updated] = await GatewayUser.update(
        { passwordHash },
        { where: { id, passwordHash: previousHash, active: true } },
      );
      return updated;
    },
    async activate(id: string): Promise<GatewayUser | null> {
      const user = await GatewayUser.findByPk(id);
      if (!user) return null;
      await user.update({ active: true });
      return user;
    },
  };
}
