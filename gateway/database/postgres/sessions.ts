import { DataTypes, Model, Op, type InferAttributes, type InferCreationAttributes, type Sequelize } from 'sequelize';
import { DateTime } from 'luxon';
import type { GatewayUser } from './index.ts';

export class GatewaySession extends Model<InferAttributes<GatewaySession>, InferCreationAttributes<GatewaySession>> {
  declare tokenHash: string;

  declare userId: string;

  declare expiresAt: Date;
}

export async function initializeSessions(database: Sequelize, User: typeof GatewayUser) {
  GatewaySession.init(
    {
      tokenHash: { type: DataTypes.STRING(64), primaryKey: true },
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: User, key: 'id' },
        onDelete: 'CASCADE',
      },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
    },
    {
      sequelize: database,
      tableName: 'gateway_sessions',
      timestamps: false,
      indexes: [{ fields: ['expiresAt'] }],
    },
  );
  await GatewaySession.sync();

  return {
    async create(tokenHash: string, userId: string, seconds: number): Promise<GatewaySession> {
      await GatewaySession.destroy({ where: { expiresAt: { [Op.lte]: DateTime.now().toJSDate() } } });
      return GatewaySession.create({
        tokenHash,
        userId,
        expiresAt: DateTime.now().plus({ seconds }).toJSDate(),
      });
    },
    findActive: (tokenHash: string): Promise<GatewaySession | null> =>
      GatewaySession.findOne({
        where: { tokenHash, expiresAt: { [Op.gt]: DateTime.now().toJSDate() } },
      }),
    revoke: (tokenHash: string): Promise<number> => GatewaySession.destroy({ where: { tokenHash } }),
  };
}
