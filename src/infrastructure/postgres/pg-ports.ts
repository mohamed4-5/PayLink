import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { LedgerService } from '../../ledger/ledger.service.js';
import type { LedgerEntryInput } from '../../ledger/ledger.types.js';
import type {
  AgentCommissionRequest,
  AuditEntryInput,
  AuditPort,
  BillerCatalogPort,
  BillerServiceCatalogEntry,
  HoldFundsResult,
  IdempotencyPort,
  IdempotencyReservationResult,
  TransactionContext,
  WalletBalanceSnapshot,
  WalletCaptureRequest,
  WalletHoldRequest,
  WalletPort,
  WalletReleaseRequest,
} from '../../modules/payment-processing/ports.js';
import { isPgTx, PgExecutor } from './pg-transaction.js';
import type { PgTransactionContext } from './pg-transaction.js';

/* ------------------------------------------------------------------ */
/* Wallet / ledger                                                     */
/* ------------------------------------------------------------------ */

@Injectable()
export class PgWalletPort implements WalletPort {
  private readonly db: PgExecutor;

  constructor(
    private readonly database: DatabaseService,
    private readonly ledger: LedgerService,
  ) {
    this.db = new PgExecutor(database);
  }

  async getBalance(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<WalletBalanceSnapshot> {
    const result = await this.db.query<{ available: string; held: string }>(
      tx,
      `SELECT
         COALESCE(SUM(le.amount_piasters) FILTER (WHERE le.bucket = 'AVAILABLE'), 0)::text AS available,
         COALESCE(SUM(le.amount_piasters) FILTER (WHERE le.bucket = 'HELD'), 0)::text AS held
       FROM wallets w LEFT JOIN ledger_entries le ON le.wallet_id = w.id
       WHERE w.account_id = $1 AND w.kind = 'USER'`,
      [accountId],
    );
    return {
      accountId,
      availablePiasters: BigInt(result.rows[0]?.available ?? '0'),
      heldPiasters: BigInt(result.rows[0]?.held ?? '0'),
    };
  }

  async holdFunds(
    request: WalletHoldRequest,
    tx?: TransactionContext,
  ): Promise<HoldFundsResult> {
    return this.inTx(tx, async (ptx) => {
      const walletId = await this.userWalletId(ptx, request.accountId);
      if (!walletId) {
        return { ok: false, reason: 'WALLET_NOT_FOUND', availablePiasters: 0n };
      }
      const existing = await this.existingGroup(ptx, request.paymentId, 'HOLD');
      if (existing) {
        return {
          ok: true,
          ledgerGroupId: existing,
          snapshot: await this.getBalance(request.accountId, ptx),
        };
      }
      // Row lock on the wallet serialises concurrent holds (hard case 4).
      await ptx.client.query(
        `SELECT id FROM wallets WHERE id = $1 FOR UPDATE`,
        [walletId],
      );
      const before = await this.getBalance(request.accountId, ptx);
      if (before.availablePiasters < request.totalPiasters) {
        return {
          ok: false,
          reason: 'INSUFFICIENT_FUNDS',
          availablePiasters: before.availablePiasters,
        };
      }
      const total = request.totalPiasters.toString();
      const group = await this.ledger.recordTransactionWithClient(ptx.client, [
        this.entry(
          walletId,
          'HOLD',
          'AVAILABLE',
          `-${total}`,
          request.paymentId,
        ),
        this.entry(walletId, 'HOLD', 'HELD', total, request.paymentId),
      ]);
      return {
        ok: true,
        ledgerGroupId: group.groupId,
        snapshot: await this.getBalance(request.accountId, ptx),
      };
    });
  }

  async captureHeldFunds(
    request: WalletCaptureRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }> {
    return this.inTx(tx, async (ptx) => {
      const existing = await this.existingGroup(
        ptx,
        request.paymentId,
        'CHARGE',
      );
      if (existing) return { ledgerGroupId: existing };
      if (await this.existingGroup(ptx, request.paymentId, 'RELEASE')) {
        throw new Error(
          `Cannot capture already-released payment ${request.paymentId}`,
        );
      }
      const userWallet = await this.requireUserWallet(
        ptx,
        request.customerAccountId,
      );
      const billerWallet = await this.billerPayableWallet(
        ptx,
        request.billerCode,
      );
      const revenueWallet = await this.systemWallet(ptx, 'PLATFORM_REVENUE');
      const total = request.amountPiasters + request.feePiasters;
      const entries: LedgerEntryInput[] = [
        this.entry(
          userWallet,
          'CHARGE',
          'HELD',
          (-total).toString(),
          request.paymentId,
        ),
        this.entry(
          billerWallet,
          'CHARGE',
          'AVAILABLE',
          request.amountPiasters.toString(),
          request.paymentId,
        ),
      ];
      if (request.feePiasters > 0n) {
        entries.push(
          this.entry(
            revenueWallet,
            'FEE',
            'AVAILABLE',
            request.feePiasters.toString(),
            request.paymentId,
          ),
        );
      }
      const group = await this.ledger.recordTransactionWithClient(
        ptx.client,
        entries,
      );
      return { ledgerGroupId: group.groupId };
    });
  }

  async releaseHeldFunds(
    request: WalletReleaseRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }> {
    return this.inTx(tx, async (ptx) => {
      const existing = await this.existingGroup(
        ptx,
        request.paymentId,
        'RELEASE',
      );
      if (existing) return { ledgerGroupId: existing };
      if (await this.existingGroup(ptx, request.paymentId, 'CHARGE')) {
        throw new Error(
          `Cannot release already-captured payment ${request.paymentId}`,
        );
      }
      const userWallet = await this.requireUserWallet(
        ptx,
        request.customerAccountId,
      );
      const total = request.totalPiasters.toString();
      const group = await this.ledger.recordTransactionWithClient(ptx.client, [
        this.entry(
          userWallet,
          'RELEASE',
          'HELD',
          `-${total}`,
          request.paymentId,
        ),
        this.entry(
          userWallet,
          'RELEASE',
          'AVAILABLE',
          total,
          request.paymentId,
        ),
      ]);
      return { ledgerGroupId: group.groupId };
    });
  }

  async creditAgentCommission(
    request: AgentCommissionRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }> {
    return this.inTx(tx, async (ptx) => {
      const existing = await this.existingGroup(
        ptx,
        request.paymentId,
        'COMMISSION',
      );
      if (existing) return { ledgerGroupId: existing };
      const agentWallet = await this.requireUserWallet(
        ptx,
        request.agentAccountId,
      );
      const revenueWallet = await this.systemWallet(ptx, 'PLATFORM_REVENUE');
      const amount = request.commissionPiasters.toString();
      const group = await this.ledger.recordTransactionWithClient(ptx.client, [
        this.entry(
          revenueWallet,
          'COMMISSION',
          'AVAILABLE',
          `-${amount}`,
          request.paymentId,
        ),
        this.entry(
          agentWallet,
          'COMMISSION',
          'AVAILABLE',
          amount,
          request.paymentId,
        ),
      ]);
      return { ledgerGroupId: group.groupId };
    });
  }

  private entry(
    walletId: string,
    entryType: LedgerEntryInput['entryType'],
    bucket: LedgerEntryInput['bucket'],
    amountPiasters: string,
    paymentId: string,
  ): LedgerEntryInput {
    return { walletId, entryType, bucket, amountPiasters, paymentId };
  }

  private async inTx<T>(
    tx: TransactionContext | undefined,
    work: (tx: PgTransactionContext) => Promise<T>,
  ): Promise<T> {
    if (isPgTx(tx)) return work(tx);
    return this.database.transaction((client) =>
      work({ txId: 'wallet-local', client }),
    );
  }

  private async existingGroup(
    tx: PgTransactionContext,
    paymentId: string,
    entryType: string,
  ): Promise<string | null> {
    const result = await tx.client.query<{ group_id: string }>(
      `SELECT group_id FROM ledger_entries WHERE payment_id = $1 AND entry_type = $2 LIMIT 1`,
      [paymentId, entryType],
    );
    return result.rows[0]?.group_id ?? null;
  }

  private async userWalletId(
    tx: TransactionContext,
    accountId: string,
  ): Promise<string | null> {
    const result = await this.db.query<{ id: string }>(
      tx,
      `SELECT id FROM wallets WHERE account_id = $1 AND kind = 'USER'`,
      [accountId],
    );
    return result.rows[0]?.id ?? null;
  }

  private async requireUserWallet(
    tx: TransactionContext,
    accountId: string,
  ): Promise<string> {
    const id = await this.userWalletId(tx, accountId);
    if (!id) throw new Error(`User wallet not found for account ${accountId}`);
    return id;
  }

  private async billerPayableWallet(
    tx: TransactionContext,
    billerCode: string,
  ): Promise<string> {
    const result = await this.db.query<{ id: string }>(
      tx,
      `SELECT w.id FROM wallets w JOIN billers b ON b.id = w.biller_id
       WHERE b.code = $1 AND w.kind = 'BILLER_PAYABLE'`,
      [billerCode],
    );
    if (!result.rows[0])
      throw new Error(`Biller payable wallet missing for ${billerCode}`);
    return result.rows[0].id;
  }

  private async systemWallet(
    tx: TransactionContext,
    kind: string,
  ): Promise<string> {
    const result = await this.db.query<{ id: string }>(
      tx,
      `SELECT id FROM wallets WHERE kind = $1 LIMIT 1`,
      [kind],
    );
    if (!result.rows[0]) throw new Error(`System wallet ${kind} missing`);
    return result.rows[0].id;
  }
}

/* ------------------------------------------------------------------ */
/* Idempotency keys                                                    */
/* ------------------------------------------------------------------ */

@Injectable()
export class PgIdempotencyPort implements IdempotencyPort {
  private readonly db: PgExecutor;

  constructor(database: DatabaseService) {
    this.db = new PgExecutor(database);
  }

  async lookup(
    params: {
      accountId: string;
      idempotencyKey: string;
      requestHash: string;
      now: Date;
    },
    tx?: TransactionContext,
  ): Promise<Exclude<
    IdempotencyReservationResult,
    { status: 'RESERVED' }
  > | null> {
    const row = await this.find(tx, params.accountId, params.idempotencyKey);
    if (!row || row.expires_at.getTime() <= params.now.getTime()) return null;
    return this.classify(row, params.requestHash);
  }

  async reserve(
    params: {
      accountId: string;
      idempotencyKey: string;
      requestHash: string;
      now: Date;
      ttlMs: number;
    },
    tx?: TransactionContext,
  ): Promise<IdempotencyReservationResult> {
    const existing = await this.find(
      tx,
      params.accountId,
      params.idempotencyKey,
    );
    if (existing) {
      if (existing.expires_at.getTime() > params.now.getTime()) {
        return this.classify(existing, params.requestHash);
      }
      await this.db.query(tx, `DELETE FROM idempotency_keys WHERE id = $1`, [
        existing.id,
      ]);
    }
    const inserted = await this.db.query(
      tx,
      `INSERT INTO idempotency_keys (account_id, idem_key, request_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account_id, idem_key) DO NOTHING`,
      [
        params.accountId,
        params.idempotencyKey,
        params.requestHash,
        new Date(params.now.getTime() + params.ttlMs),
        params.now,
      ],
    );
    if (inserted.rowCount === 1) return { status: 'RESERVED' };
    const winner = await this.find(tx, params.accountId, params.idempotencyKey);
    return winner
      ? this.classify(winner, params.requestHash)
      : { status: 'IN_PROGRESS' };
  }

  async attachPayment(
    params: { accountId: string; idempotencyKey: string; paymentId: string },
    tx?: TransactionContext,
  ): Promise<void> {
    const result = await this.db.query(
      tx,
      `UPDATE idempotency_keys SET payment_id = $3 WHERE account_id = $1 AND idem_key = $2`,
      [params.accountId, params.idempotencyKey, params.paymentId],
    );
    if (result.rowCount !== 1) {
      throw new Error('Cannot attach payment to missing idempotency record');
    }
  }

  async releaseReservation(
    params: { accountId: string; idempotencyKey: string },
    tx?: TransactionContext,
  ): Promise<void> {
    await this.db.query(
      tx,
      `DELETE FROM idempotency_keys WHERE account_id = $1 AND idem_key = $2 AND payment_id IS NULL`,
      [params.accountId, params.idempotencyKey],
    );
  }

  private async find(
    tx: TransactionContext | undefined,
    accountId: string,
    key: string,
  ) {
    const result = await this.db.query<{
      id: string;
      request_hash: string;
      payment_id: string | null;
      expires_at: Date;
    }>(
      tx,
      `SELECT id, request_hash, payment_id, expires_at FROM idempotency_keys
       WHERE account_id = $1 AND idem_key = $2`,
      [accountId, key],
    );
    return result.rows[0] ?? null;
  }

  private classify(
    row: { request_hash: string; payment_id: string | null },
    requestHash: string,
  ): Exclude<IdempotencyReservationResult, { status: 'RESERVED' }> {
    if (row.request_hash !== requestHash) {
      return { status: 'CONFLICT', existingHash: row.request_hash };
    }
    if (!row.payment_id) return { status: 'IN_PROGRESS' };
    return { status: 'REPLAY', paymentId: row.payment_id };
  }
}

/* ------------------------------------------------------------------ */
/* Audit log                                                           */
/* ------------------------------------------------------------------ */

@Injectable()
export class PgAuditPort implements AuditPort {
  private readonly db: PgExecutor;

  constructor(database: DatabaseService) {
    this.db = new PgExecutor(database);
  }

  async record(entry: AuditEntryInput, tx?: TransactionContext): Promise<void> {
    await this.db.query(
      tx,
      `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, NOW()))`,
      [
        entry.actorAccountId ?? null,
        entry.action,
        entry.targetType,
        entry.targetId,
        entry.reason ?? null,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
        entry.createdAt ?? null,
      ],
    );
  }
}

/* ------------------------------------------------------------------ */
/* Biller catalog lookup used by payment processing                    */
/* ------------------------------------------------------------------ */

@Injectable()
export class PgBillerCatalogPort implements BillerCatalogPort {
  private readonly db: PgExecutor;

  constructor(database: DatabaseService) {
    this.db = new PgExecutor(database);
  }

  async findService(
    billerCode: string,
    serviceCode: string,
    tx?: TransactionContext,
  ): Promise<BillerServiceCatalogEntry | null> {
    const result = await this.db.query<{
      biller_active: boolean;
      service_active: boolean;
      require_exact_amount: boolean;
    }>(
      tx,
      `SELECT b.active AS biller_active, s.active AS service_active, s.require_exact_amount
       FROM biller_services s JOIN billers b ON b.id = s.biller_id
       WHERE b.code = $1 AND s.code = $2`,
      [billerCode, serviceCode],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      billerCode,
      serviceCode,
      isActive: row.biller_active && row.service_active,
      requireExactAmount: row.require_exact_amount,
    };
  }
}
