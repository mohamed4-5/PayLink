import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service.js';
import type {
  LedgerEntryInput,
  LedgerTransactionResult,
} from './ledger.types.js';

@Injectable()
export class LedgerService {
  constructor(private readonly database: DatabaseService) {}

  async recordTransaction(
    entries: LedgerEntryInput[],
  ): Promise<LedgerTransactionResult> {
    return this.database.transaction((client) =>
      this.recordTransactionWithClient(client, entries),
    );
  }

  async recordTransactionWithClient(
    client: PoolClient,
    entries: LedgerEntryInput[],
  ): Promise<LedgerTransactionResult> {
    if (!Array.isArray(entries) || entries.length < 2) {
      throw new BadRequestException(
        'A ledger transaction requires at least two entries.',
      );
    }

    let total = 0n;

    for (const entry of entries) {
      if (
        !/^-?\d+$/.test(entry.amountPiasters) ||
        entry.amountPiasters === '0' ||
        !entry.walletId
      ) {
        throw new BadRequestException('Invalid ledger entry.');
      }

      total += BigInt(entry.amountPiasters);
    }

    if (total !== 0n) {
      throw new BadRequestException(
        'Ledger transaction entries must balance to zero.',
      );
    }

    const groupId = randomUUID();

    const walletKinds = await this.lockWallets(client, entries);

    const balances = await this.getUserBalances(client, entries, walletKinds);

    this.validateUserBalances(entries, walletKinds, balances);

    for (const entry of entries) {
      await client.query(
        `
          INSERT INTO ledger_entries (
            wallet_id,
            group_id,
            entry_type,
            bucket,
            amount_piasters,
            payment_id,
            refund_request_id
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [
          entry.walletId,
          groupId,
          entry.entryType,
          entry.bucket,
          entry.amountPiasters,
          entry.paymentId ?? null,
          entry.refundRequestId ?? null,
        ],
      );
    }

    return {
      groupId,
      entriesCount: entries.length,
    };
  }

  private async lockWallets(
    client: PoolClient,
    entries: LedgerEntryInput[],
  ): Promise<Map<string, string>> {
    const walletIds = [
      ...new Set(entries.map((entry) => entry.walletId)),
    ].sort();

    const walletKinds = new Map<string, string>();

    // Only customer/agent (USER) wallets are row-locked: their balance must never
    // go negative. System wallets (platform revenue, biller payable) are not
    // balance-checked, and locking them would serialise every payment.
    for (const walletId of walletIds) {
      const result = await client.query<{
        id: string;
        kind: string;
      }>(
        `
          WITH locked_user_wallet AS (
            SELECT id FROM wallets
            WHERE id = $1 AND kind = 'USER'
            FOR UPDATE
          )
          SELECT w.id, w.kind
          FROM wallets w
          LEFT JOIN locked_user_wallet l ON l.id = w.id
          WHERE w.id = $1
        `,
        [walletId],
      );

      const wallet = result.rows[0];

      if (!wallet) {
        throw new NotFoundException('Wallet not found.');
      }

      walletKinds.set(wallet.id, wallet.kind);
    }

    return walletKinds;
  }

  private async getUserBalances(
    client: PoolClient,
    entries: LedgerEntryInput[],
    walletKinds: Map<string, string>,
  ): Promise<Map<string, bigint>> {
    const balances = new Map<string, bigint>();

    const userWalletIds = [
      ...new Set(
        entries
          .filter((entry) => walletKinds.get(entry.walletId) === 'USER')
          .map((entry) => entry.walletId),
      ),
    ];

    for (const walletId of userWalletIds) {
      const result = await client.query<{
        bucket: string;
        balance: string;
      }>(
        `
          SELECT
            bucket,
            COALESCE(SUM(amount_piasters), 0)::text AS balance
          FROM ledger_entries
          WHERE wallet_id = $1
          GROUP BY bucket
        `,
        [walletId],
      );

      for (const row of result.rows) {
        balances.set(`${walletId}:${row.bucket}`, BigInt(row.balance));
      }
    }

    return balances;
  }

  private validateUserBalances(
    entries: LedgerEntryInput[],
    walletKinds: Map<string, string>,
    balances: Map<string, bigint>,
  ): void {
    const changes = new Map<string, bigint>();

    for (const entry of entries) {
      if (walletKinds.get(entry.walletId) !== 'USER') {
        continue;
      }

      const key = `${entry.walletId}:${entry.bucket}`;
      const amount = BigInt(entry.amountPiasters);

      changes.set(key, (changes.get(key) ?? 0n) + amount);
    }

    for (const [key, change] of changes) {
      const currentBalance = balances.get(key) ?? 0n;

      if (currentBalance + change < 0n) {
        throw new BadRequestException('Insufficient wallet balance.');
      }
    }
  }
}
