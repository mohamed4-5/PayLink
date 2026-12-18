import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import type { TransactionContext } from '../payment-processing/ports.js';
import { PgExecutor } from '../../infrastructure/postgres/pg-transaction.js';

/**
 * Business rules live in the system_configs table (brief section 2.6: "put them
 * in configuration, not in code"). Values are read on every use, so an admin
 * change applies to the next payment without a redeploy (FR-24).
 */
@Injectable()
export class ConfigService {
  static readonly EDITABLE_KEYS = [
    'fee_rules',
    'limits',
    'notification_retry',
  ] as const;
  private readonly db: PgExecutor;

  constructor(private readonly database: DatabaseService) {
    this.db = new PgExecutor(database);
  }

  async get<T>(key: string, tx?: TransactionContext): Promise<T> {
    const result = await this.db.query<{ config_value: T }>(
      tx,
      `SELECT config_value FROM system_configs WHERE config_key = $1`,
      [key],
    );
    if (!result.rows[0])
      throw new NotFoundException(`Configuration ${key} not found`);
    return result.rows[0].config_value;
  }

  async list(): Promise<
    Array<{ key: string; value: unknown; updatedAt: Date }>
  > {
    const result = await this.database.query<{
      config_key: string;
      config_value: unknown;
      updated_at: Date;
    }>(
      `SELECT config_key, config_value, updated_at FROM system_configs ORDER BY config_key`,
    );
    return result.rows.map((r) => ({
      key: r.config_key,
      value: r.config_value,
      updatedAt: r.updated_at,
    }));
  }

  /** Validates with the given function, stores the value and writes an audit record. */
  async set(
    key: string,
    value: unknown,
    actorAccountId: string,
    validate: (value: unknown) => void,
  ): Promise<void> {
    if (!(ConfigService.EDITABLE_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException(`Configuration ${key} cannot be edited`);
    }
    try {
      validate(value);
    } catch (error) {
      throw new BadRequestException(
        `Invalid ${key}: ${(error as Error).message}`,
      );
    }
    await this.database.transaction(async (client) => {
      const before = await client.query(
        `SELECT config_value FROM system_configs WHERE config_key = $1`,
        [key],
      );
      await client.query(
        `INSERT INTO system_configs (config_key, config_value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = NOW()`,
        [key, JSON.stringify(value)],
      );
      await client.query(
        `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason, metadata)
         VALUES ($1, 'CONFIG_UPDATED', 'SYSTEM_CONFIG', $2, 'Admin changed configuration', $3)`,
        [
          actorAccountId,
          key,
          JSON.stringify({
            before: before.rows[0]?.config_value ?? null,
            after: value,
          }),
        ],
      );
    });
  }
}
