import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { LedgerService } from '../../ledger/ledger.service.js';
import type { LedgerEntryInput } from '../../ledger/ledger.types.js';

/**
 * FR-27: refund of a Completed payment. The payment stays Completed (final
 * state); the refund is a refund request plus REFUND / COMMISSION_REVERSAL
 * ledger entries, approved by support.
 */
@Injectable()
export class RefundsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly ledger: LedgerService,
  ) {}

  async request(reference: string, accountId: string, reason: string) {
    const payment = await this.database.query<{
      id: string;
      state: string;
      customer_account_id: string;
    }>(
      `SELECT id, state, customer_account_id FROM payments WHERE reference = $1`,
      [reference],
    );
    const p = payment.rows[0];
    if (!p || p.customer_account_id !== accountId)
      throw new NotFoundException(`Payment not found: ${reference}`);
    if (p.state !== 'COMPLETED')
      throw new BadRequestException('Only completed payments can be refunded');
    const open = await this.database.query(
      `SELECT 1 FROM refund_requests WHERE payment_id = $1 AND status IN ('PENDING', 'APPROVED')`,
      [p.id],
    );
    if (open.rows.length)
      throw new ConflictException(
        'A refund request already exists for this payment',
      );
    const result = await this.database.query(
      `INSERT INTO refund_requests (payment_id, requested_by, reason) VALUES ($1, $2, $3)
       RETURNING id, payment_id, status, reason, created_at`,
      [p.id, accountId, reason.slice(0, 500) || null],
    );
    await this.database.query(
      `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
       VALUES ($1, 'REFUND_REQUESTED', 'PAYMENT', $2, $3)`,
      [accountId, p.id, reason || null],
    );
    return result.rows[0];
  }

  async listPending() {
    const result = await this.database.query(
      `SELECT r.id, r.status, r.reason, r.created_at, p.reference, p.total_piasters::text
       FROM refund_requests r JOIN payments p ON p.id = r.payment_id
       WHERE r.status = 'PENDING' ORDER BY r.created_at`,
    );
    return result.rows;
  }

  async decide(
    requestId: string,
    approve: boolean,
    staffId: string,
    note?: string,
  ) {
    return this.database.transaction(async (client) => {
      const req = await client.query<{
        id: string;
        status: string;
        payment_id: string;
        reference: string;
        customer_account_id: string;
        agent_account_id: string | null;
        biller_id: string;
        amount_piasters: string;
        fee_piasters: string;
        commission_piasters: string;
        total_piasters: string;
      }>(
        `SELECT r.id, r.status, r.payment_id, p.reference, p.customer_account_id, p.agent_account_id, s.biller_id,
                p.amount_piasters::text, p.fee_piasters::text, p.commission_piasters::text, p.total_piasters::text
         FROM refund_requests r JOIN payments p ON p.id = r.payment_id
         JOIN biller_services s ON s.id = p.biller_service_id
         WHERE r.id = $1 FOR UPDATE OF r`,
        [requestId],
      );
      const r = req.rows[0];
      if (!r) throw new NotFoundException('Refund request not found');
      if (r.status !== 'PENDING')
        throw new ConflictException(`Refund request is already ${r.status}`);

      if (approve) {
        const wallet = async (sql: string, params: unknown[]) => {
          const w = await client.query<{ id: string }>(sql, params);
          if (!w.rows[0]) throw new Error('Wallet missing for refund');
          return w.rows[0].id;
        };
        const user = await wallet(
          `SELECT id FROM wallets WHERE account_id = $1 AND kind = 'USER'`,
          [r.customer_account_id],
        );
        const biller = await wallet(
          `SELECT id FROM wallets WHERE biller_id = $1 AND kind = 'BILLER_PAYABLE'`,
          [r.biller_id],
        );
        const revenue = await wallet(
          `SELECT id FROM wallets WHERE kind = 'PLATFORM_REVENUE'`,
          [],
        );
        const base = { paymentId: r.payment_id, refundRequestId: r.id };
        const entries: LedgerEntryInput[] = [
          {
            ...base,
            walletId: user,
            entryType: 'REFUND',
            bucket: 'AVAILABLE',
            amountPiasters: r.total_piasters,
          },
          {
            ...base,
            walletId: biller,
            entryType: 'REFUND',
            bucket: 'AVAILABLE',
            amountPiasters: `-${r.amount_piasters}`,
          },
        ];
        if (BigInt(r.fee_piasters) > 0n) {
          entries.push({
            ...base,
            walletId: revenue,
            entryType: 'REFUND',
            bucket: 'AVAILABLE',
            amountPiasters: `-${r.fee_piasters}`,
          });
        }
        await this.ledger.recordTransactionWithClient(client, entries);
        if (r.agent_account_id && BigInt(r.commission_piasters) > 0n) {
          const agent = await wallet(
            `SELECT id FROM wallets WHERE account_id = $1 AND kind = 'USER'`,
            [r.agent_account_id],
          );
          await this.ledger.recordTransactionWithClient(client, [
            {
              ...base,
              walletId: agent,
              entryType: 'COMMISSION_REVERSAL',
              bucket: 'AVAILABLE',
              amountPiasters: `-${r.commission_piasters}`,
            },
            {
              ...base,
              walletId: revenue,
              entryType: 'COMMISSION_REVERSAL',
              bucket: 'AVAILABLE',
              amountPiasters: r.commission_piasters,
            },
          ]);
        }
      }
      const status = approve ? 'APPROVED' : 'REJECTED';
      await client.query(
        `UPDATE refund_requests SET status = $2, decided_by = $3, decided_at = NOW() WHERE id = $1`,
        [r.id, status, staffId],
      );
      await client.query(
        `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
         VALUES ($1, $2, 'PAYMENT', $3, $4)`,
        [staffId, `REFUND_REQUEST_${status}`, r.payment_id, note ?? null],
      );
      return { id: r.id, reference: r.reference, status };
    });
  }
}
