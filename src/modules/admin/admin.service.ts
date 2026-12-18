import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { DatabaseService } from '../../database/database.service.js';
import { WalletsService } from '../../wallets/wallets.service.js';

const STAFF_ROLES = ['AGENT', 'SUPPORT', 'ADMIN', 'FINANCE'] as const;

/** Account administration (FR-2, FR-21) and the first admin account. */
@Injectable()
export class AdminService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly wallets: WalletsService,
  ) {}

  /** Creates the first admin from ADMIN_PHONE / ADMIN_PASSWORD if it does not exist yet. */
  async onApplicationBootstrap(): Promise<void> {
    const phone = process.env.ADMIN_PHONE;
    const password = process.env.ADMIN_PASSWORD;
    if (!phone || !password) return;
    const existing = await this.database.query(
      `SELECT 1 FROM accounts WHERE phone = $1`,
      [phone],
    );
    if (existing.rows.length) return;
    await this.database.query(
      `INSERT INTO accounts (name, phone, password_hash, role) VALUES ('Initial admin', $1, $2, 'ADMIN')
       ON CONFLICT (phone) DO NOTHING`,
      [phone, await bcrypt.hash(password, 12)],
    );
    this.logger.log(`Seeded initial admin account ${phone}`);
  }

  async createAccount(
    input: { name: string; phone: string; password: string; role: string },
    actorId: string,
  ) {
    if (!STAFF_ROLES.includes(input?.role as (typeof STAFF_ROLES)[number])) {
      throw new BadRequestException(
        `role must be one of ${STAFF_ROLES.join(', ')}`,
      );
    }
    if (
      typeof input.phone !== 'string' ||
      !/^\+?[0-9]{7,15}$/.test(input.phone)
    ) {
      throw new BadRequestException('Invalid phone number');
    }
    if (
      typeof input.password !== 'string' ||
      input.password.length < 8 ||
      input.password.length > 72
    ) {
      throw new BadRequestException('Password must be 8 to 72 characters');
    }
    if (typeof input.name !== 'string' || input.name.trim().length < 2)
      throw new BadRequestException('name is required');
    const hash = await bcrypt.hash(input.password, 12);
    try {
      return await this.database.transaction(async (client) => {
        const result = await client.query<{ id: string; role: string }>(
          `INSERT INTO accounts (name, phone, password_hash, role) VALUES ($1, $2, $3, $4)
           RETURNING id, name, phone, role, verification_level, status, created_at`,
          [input.name.trim(), input.phone, hash, input.role],
        );
        const account = result.rows[0];
        if (account.role === 'AGENT')
          await this.wallets.createUserWallet(client, account.id);
        await client.query(
          `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
           VALUES ($1, 'ACCOUNT_CREATED', 'ACCOUNT', $2, $3)`,
          [actorId, account.id, `role ${account.role}`],
        );
        return account;
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new ConflictException('Phone number is already registered');
      throw error;
    }
  }

  verify(accountId: string, actorId: string) {
    return this.update(
      accountId,
      actorId,
      `UPDATE accounts SET verification_level = 'VERIFIED' WHERE id = $1 AND role = 'CUSTOMER'`,
      'ACCOUNT_VERIFIED',
      'Customer upgraded to VERIFIED',
    );
  }

  block(accountId: string, actorId: string, reason: string) {
    return this.update(
      accountId,
      actorId,
      `UPDATE accounts SET status = 'BLOCKED' WHERE id = $1 AND role IN ('CUSTOMER', 'AGENT')`,
      'ACCOUNT_BLOCKED',
      reason || 'Blocked by support',
    );
  }

  unblock(accountId: string, actorId: string, reason: string) {
    return this.update(
      accountId,
      actorId,
      `UPDATE accounts SET status = 'ACTIVE', blocked_until = NULL WHERE id = $1 AND role IN ('CUSTOMER', 'AGENT')`,
      'ACCOUNT_UNBLOCKED',
      reason || 'Unblocked by support',
    );
  }

  async auditLog(limit = 100, action?: string) {
    const result = await this.database.query(
      `SELECT id, actor_account_id, action, target_type, target_id, reason, metadata, created_at
       FROM audit_logs WHERE ($2::text IS NULL OR action = $2)
       ORDER BY created_at DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500), action ?? null],
    );
    return result.rows;
  }

  private async update(
    accountId: string,
    actorId: string,
    sql: string,
    action: string,
    reason: string,
  ) {
    return this.database.transaction(async (client) => {
      const result = await client.query(sql, [accountId]);
      if (result.rowCount !== 1)
        throw new NotFoundException('Account not found or not allowed');
      await client.query(
        `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
         VALUES ($1, $2, 'ACCOUNT', $3, $4)`,
        [actorId, action, accountId, reason],
      );
      const account = await client.query(
        `SELECT id, name, phone, role, verification_level, status, blocked_until FROM accounts WHERE id = $1`,
        [accountId],
      );
      return account.rows[0];
    });
  }
}
