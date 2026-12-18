import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';

/** Read-side queries for payments, support search and the admin dashboard. */
@Injectable()
export class PaymentQueriesService {
  constructor(private readonly database: DatabaseService) {}

  async listForAccount(accountId: string, limit: number, offset: number) {
    const lim =
      Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20;
    const off = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const result = await this.database.query(
      `SELECT p.reference, b.code AS biller_code, s.code AS service_code, p.state,
              p.amount_piasters::text, p.fee_piasters::text, p.total_piasters::text,
              p.failure_reason, p.created_at, p.updated_at
       FROM payments p JOIN biller_services s ON s.id = p.biller_service_id JOIN billers b ON b.id = s.biller_id
       WHERE p.customer_account_id = $1 OR p.agent_account_id = $1
       ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`,
      [accountId, lim, off],
    );
    return { items: result.rows, limit: lim, offset: off };
  }

  /** FR-20: full picture of a payment for support. */
  async supportView(reference: string) {
    const payment = await this.database.query(
      `SELECT p.*, p.amount_piasters::text AS amount_piasters, p.fee_piasters::text AS fee_piasters,
              p.total_piasters::text AS total_piasters, p.commission_piasters::text AS commission_piasters,
              b.code AS biller_code, s.code AS service_code, a.phone AS customer_phone, a.name AS customer_name
       FROM payments p JOIN biller_services s ON s.id = p.biller_service_id JOIN billers b ON b.id = s.biller_id
       JOIN accounts a ON a.id = p.customer_account_id
       WHERE p.reference = $1`,
      [reference],
    );
    const p = payment.rows[0];
    if (!p) throw new NotFoundException(`Payment not found: ${reference}`);
    const [history, ledger, notifications, audit, refunds] = await Promise.all([
      this.database.query(
        `SELECT from_state, to_state, reason, changed_at FROM payment_state_changes WHERE payment_id = $1 ORDER BY changed_at, seq`,
        [p.id],
      ),
      this.database.query(
        `SELECT le.group_id, w.kind AS wallet_kind, le.entry_type, le.bucket, le.amount_piasters::text, le.created_at
         FROM ledger_entries le JOIN wallets w ON w.id = le.wallet_id WHERE le.payment_id = $1 ORDER BY le.created_at`,
        [p.id],
      ),
      this.database.query(
        `SELECT type, channel, status, attempts, last_error, updated_at FROM notifications WHERE payment_id = $1 ORDER BY created_at`,
        [p.id],
      ),
      this.database.query(
        `SELECT actor_account_id, action, reason, created_at FROM audit_logs WHERE target_id = $1 ORDER BY created_at`,
        [p.id],
      ),
      this.database.query(
        `SELECT id, status, reason, created_at, decided_at FROM refund_requests WHERE payment_id = $1`,
        [p.id],
      ),
    ]);
    return {
      payment: p,
      stateHistory: history.rows,
      ledgerEntries: ledger.rows,
      notifications: notifications.rows,
      auditTrail: audit.rows,
      refundRequests: refunds.rows,
    };
  }

  /** FR-28: payments, fees earned, commissions paid and failures per biller for a day (Cairo time). */
  async dailyTotals(date: string) {
    const result = await this.database.query(
      `SELECT b.code AS biller_code,
              COUNT(*) FILTER (WHERE p.state = 'COMPLETED')::int AS completed_payments,
              COALESCE(SUM(p.amount_piasters) FILTER (WHERE p.state = 'COMPLETED'), 0)::text AS amount_piasters,
              COALESCE(SUM(p.fee_piasters) FILTER (WHERE p.state = 'COMPLETED'), 0)::text AS fees_piasters,
              COALESCE(SUM(p.commission_piasters) FILTER (WHERE p.state = 'COMPLETED' AND p.agent_account_id IS NOT NULL), 0)::text AS commissions_piasters,
              COUNT(*) FILTER (WHERE p.state IN ('FAILED', 'REFUNDED'))::int AS failures,
              COUNT(*) FILTER (WHERE p.state = 'REJECTED')::int AS rejected,
              COUNT(*) FILTER (WHERE p.state = 'UNKNOWN')::int AS unknown
       FROM billers b
       LEFT JOIN biller_services s ON s.biller_id = b.id
       LEFT JOIN payments p ON p.biller_service_id = s.id
         AND (p.created_at AT TIME ZONE 'Africa/Cairo')::date = $1::date
       GROUP BY b.code ORDER BY b.code`,
      [date],
    );
    return { date, billers: result.rows };
  }
}
