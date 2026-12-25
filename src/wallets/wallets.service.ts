import {
  Injectable,
  NotFoundException,
  OnModuleInit,
  InternalServerErrorException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { randomBytes } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { DatabaseService } from '../database/database.service.js';
import type { WalletBalance, WalletResponse } from './wallets.types.js';

@Injectable()
export class WalletsService implements OnModuleInit {
  constructor(private readonly database: DatabaseService) {}

  async onModuleInit(): Promise<void> {
    await this.initializeSystemWallets();
  }

  private async initializeSystemWallets(): Promise<void> {
    const passwordHash = await bcrypt.hash(randomBytes(32).toString('hex'), 12);

    await this.database.transaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('paylink.system-wallets.init'))`,
      );

      let result = await client.query<{
        id: string;
        role: string;
      }>(
        `
          SELECT id, role
          FROM accounts
          WHERE phone = 'SYSTEM_INTERNAL'
          LIMIT 1
        `,
      );

      let systemAccount = result.rows[0];

      if (!systemAccount) {
        result = await client.query(
          `
            INSERT INTO accounts (
              name,
              phone,
              password_hash,
              role
            )
            VALUES (
              'PayLink System',
              'SYSTEM_INTERNAL',
              $1,
              'SYSTEM'
            )
            RETURNING id, role
          `,
          [passwordHash],
        );

        systemAccount = result.rows[0];
      }

      if (systemAccount.role !== 'SYSTEM') {
        throw new InternalServerErrorException(
          'Reserved system account has an invalid role.',
        );
      }

      await client.query(
        `
          INSERT INTO wallets (account_id, kind, currency)
          VALUES ($1, 'EXTERNAL_FUNDING', 'EGP')
          ON CONFLICT (kind)
          WHERE kind = 'EXTERNAL_FUNDING'
          DO NOTHING
        `,
        [systemAccount.id],
      );

      await client.query(
        `
          INSERT INTO wallets (account_id, kind, currency)
          VALUES ($1, 'PLATFORM_REVENUE', 'EGP')
          ON CONFLICT (kind)
          WHERE kind = 'PLATFORM_REVENUE'
          DO NOTHING
        `,
        [systemAccount.id],
      );

      const wallets = await client.query<{
        account_id: string;
        kind: string;
      }>(
        `
          SELECT account_id, kind
          FROM wallets
          WHERE kind IN (
            'EXTERNAL_FUNDING',
            'PLATFORM_REVENUE'
          )
        `,
      );

      if (
        wallets.rows.length !== 2 ||
        wallets.rows.some((wallet) => wallet.account_id !== systemAccount.id)
      ) {
        throw new InternalServerErrorException(
          'System wallets are missing or owned by another account.',
        );
      }
    });
  }

  async createUserWallet(
    client: PoolClient,
    accountId: string,
  ): Promise<WalletResponse> {
    const result = await client.query<WalletResponse>(
      `
        INSERT INTO wallets (account_id, kind, currency)
        VALUES ($1, 'USER', 'EGP')
        RETURNING id, account_id, kind, currency, created_at
      `,
      [accountId],
    );

    return result.rows[0];
  }

  async getUserWallet(accountId: string) {
    const result = await this.database.query<WalletResponse & WalletBalance>(
      `
        SELECT
          w.id,
          w.account_id,
          w.kind,
          w.currency,
          w.created_at,
          COALESCE(
            SUM(le.amount_piasters)
              FILTER (WHERE le.bucket = 'AVAILABLE'),
            0
          )::text AS available_piasters,
          COALESCE(
            SUM(le.amount_piasters)
              FILTER (WHERE le.bucket = 'HELD'),
            0
          )::text AS held_piasters
        FROM wallets w
        LEFT JOIN ledger_entries le
          ON le.wallet_id = w.id
        WHERE w.account_id = $1
          AND w.kind = 'USER'
        GROUP BY w.id
        LIMIT 1
      `,
      [accountId],
    );

    const wallet = result.rows[0];

    if (!wallet) {
      throw new NotFoundException('Wallet not found.');
    }

    return wallet;
  }

  async getTransactions(accountId: string, limit: number, offset: number) {
    const lim =
      Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20;
    const off = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const result = await this.database.query(
      `
        SELECT le.group_id, le.entry_type, le.bucket, le.amount_piasters::text,
               p.reference AS payment_reference, le.created_at
        FROM ledger_entries le
        JOIN wallets w ON w.id = le.wallet_id
        LEFT JOIN payments p ON p.id = le.payment_id
        WHERE w.account_id = $1 AND w.kind = 'USER'
        ORDER BY le.created_at DESC, le.id
        LIMIT $2 OFFSET $3
      `,
      [accountId, lim, off],
    );
    return { items: result.rows, limit: lim, offset: off };
  }
}
