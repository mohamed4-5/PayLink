import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { PaymentStatus } from '../../modules/payment-processing/payment-state-machine.js';
import type {
  PaymentRecord,
  PaymentRepositoryPort,
  PaymentStateChangeRecord,
  ScheduleUnknownRetryInput,
  TransactionContext,
  UpdatePaymentTransitionInput,
} from '../../modules/payment-processing/ports.js';
import { PgExecutor } from './pg-transaction.js';

interface PaymentRow {
  id: string;
  reference: string;
  biller_reference: string | null;
  customer_account_id: string;
  agent_account_id: string | null;
  biller_code: string;
  service_code: string;
  bill_fields: Record<string, unknown>;
  state: PaymentStatus;
  amount_piasters: string;
  fee_piasters: string;
  commission_piasters: string;
  total_piasters: string;
  failure_reason: string | null;
  retry_attempt: number;
  next_retry_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const SELECT_PAYMENT = `
  SELECT p.id, p.reference, p.biller_reference, p.customer_account_id,
         p.agent_account_id, b.code AS biller_code, s.code AS service_code,
         p.bill_fields, p.state, p.amount_piasters::text, p.fee_piasters::text,
         p.commission_piasters::text, p.total_piasters::text, p.failure_reason,
         p.retry_attempt, p.next_retry_at, p.created_at, p.updated_at
  FROM payments p
  JOIN biller_services s ON s.id = p.biller_service_id
  JOIN billers b ON b.id = s.biller_id
`;

export function toPaymentRecord(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    reference: row.reference,
    billerReference: row.biller_reference,
    customerAccountId: row.customer_account_id,
    agentAccountId: row.agent_account_id,
    billerCode: row.biller_code,
    serviceCode: row.service_code,
    billFields: row.bill_fields ?? {},
    state: row.state,
    amountPiasters: BigInt(row.amount_piasters),
    feePiasters: BigInt(row.fee_piasters),
    commissionPiasters: BigInt(row.commission_piasters),
    totalPiasters: BigInt(row.total_piasters),
    failureReason: row.failure_reason,
    retryAttempt: row.retry_attempt,
    nextRetryAt: row.next_retry_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

@Injectable()
export class PgPaymentRepository implements PaymentRepositoryPort {
  private readonly db: PgExecutor;

  constructor(database: DatabaseService) {
    this.db = new PgExecutor(database);
  }

  async create(
    payment: PaymentRecord,
    initialReason?: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord> {
    const service = await this.db.query<{ id: string }>(
      tx,
      `SELECT s.id FROM biller_services s JOIN billers b ON b.id = s.biller_id
       WHERE b.code = $1 AND s.code = $2`,
      [payment.billerCode, payment.serviceCode],
    );
    if (!service.rows[0]) {
      throw new Error(
        `Unknown biller service ${payment.billerCode}/${payment.serviceCode}`,
      );
    }
    await this.db.query(
      tx,
      `INSERT INTO payments (
         id, reference, biller_reference, customer_account_id, agent_account_id,
         biller_service_id, bill_fields, state, amount_piasters, fee_piasters,
         commission_piasters, failure_reason, retry_attempt, next_retry_at,
         created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        payment.id,
        payment.reference,
        payment.billerReference,
        payment.customerAccountId,
        payment.agentAccountId,
        service.rows[0].id,
        JSON.stringify(payment.billFields ?? {}),
        payment.state,
        payment.amountPiasters.toString(),
        payment.feePiasters.toString(),
        payment.commissionPiasters.toString(),
        payment.failureReason,
        payment.retryAttempt,
        payment.nextRetryAt,
        payment.createdAt,
        payment.updatedAt,
      ],
    );
    await this.db.query(
      tx,
      `INSERT INTO payment_state_changes (payment_id, from_state, to_state, reason, changed_at)
       VALUES ($1, NULL, $2, $3, $4)`,
      [payment.id, payment.state, initialReason ?? null, payment.createdAt],
    );
    const created = await this.findById(payment.id, tx);
    if (!created)
      throw new Error(`Payment ${payment.id} vanished after insert`);
    return created;
  }

  async findById(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord | null> {
    const result = await this.db.query<PaymentRow>(
      tx,
      `${SELECT_PAYMENT} WHERE p.id = $1`,
      [paymentId],
    );
    return result.rows[0] ? toPaymentRecord(result.rows[0]) : null;
  }

  async findByReference(
    reference: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord | null> {
    const result = await this.db.query<PaymentRow>(
      tx,
      `${SELECT_PAYMENT} WHERE p.reference = $1`,
      [reference],
    );
    return result.rows[0] ? toPaymentRecord(result.rows[0]) : null;
  }

  async updateTransition(
    input: UpdatePaymentTransitionInput,
    tx?: TransactionContext,
  ): Promise<PaymentRecord> {
    const sets: string[] = ['state = $3', 'updated_at = $4'];
    const values: unknown[] = [
      input.paymentId,
      input.expectedFromState,
      input.nextState,
      input.updatedAt,
    ];
    const optional: Array<[string, unknown]> = [];
    if (input.billerReference !== undefined)
      optional.push(['biller_reference', input.billerReference]);
    if (input.failureReason !== undefined)
      optional.push(['failure_reason', input.failureReason]);
    if (input.retryAttempt !== undefined)
      optional.push(['retry_attempt', input.retryAttempt]);
    if (input.nextRetryAt !== undefined)
      optional.push(['next_retry_at', input.nextRetryAt]);
    for (const [column, value] of optional) {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    }
    const result = await this.db.query(
      tx,
      `UPDATE payments SET ${sets.join(', ')} WHERE id = $1 AND state = $2`,
      values,
    );
    if (result.rowCount !== 1) {
      throw new Error(
        `Optimistic state mismatch for ${input.paymentId}: expected ${input.expectedFromState}`,
      );
    }
    if (input.expectedFromState !== input.nextState) {
      await this.db.query(
        tx,
        `INSERT INTO payment_state_changes (payment_id, from_state, to_state, reason, changed_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          input.paymentId,
          input.expectedFromState,
          input.nextState,
          input.reason ?? null,
          input.updatedAt,
        ],
      );
    }
    const updated = await this.findById(input.paymentId, tx);
    if (!updated) throw new Error(`Payment not found: ${input.paymentId}`);
    return updated;
  }

  async scheduleNextUnknownRetry(
    input: ScheduleUnknownRetryInput,
    tx?: TransactionContext,
  ): Promise<PaymentRecord> {
    const result = await this.db.query(
      tx,
      `UPDATE payments SET retry_attempt = $2, next_retry_at = $3, updated_at = $4
       WHERE id = $1 AND state = 'UNKNOWN'`,
      [input.paymentId, input.retryAttempt, input.nextRetryAt, input.updatedAt],
    );
    if (result.rowCount !== 1) {
      throw new Error(`Cannot schedule Unknown retry for ${input.paymentId}`);
    }
    const updated = await this.findById(input.paymentId, tx);
    if (!updated) throw new Error(`Payment not found: ${input.paymentId}`);
    return updated;
  }

  async getStateHistory(
    paymentId: string,
  ): Promise<readonly PaymentStateChangeRecord[]> {
    const result = await this.db.query<{
      id: string;
      payment_id: string;
      from_state: PaymentStatus | null;
      to_state: PaymentStatus;
      reason: string | null;
      changed_at: Date;
    }>(
      undefined,
      `SELECT id, payment_id, from_state, to_state, reason, changed_at
       FROM payment_state_changes WHERE payment_id = $1 ORDER BY changed_at, seq`,
      [paymentId],
    );
    return result.rows.map((r) => ({
      id: r.id,
      paymentId: r.payment_id,
      fromState: r.from_state,
      toState: r.to_state,
      ...(r.reason !== null ? { reason: r.reason } : {}),
      changedAt: r.changed_at,
    }));
  }

  async findStuckPayments(
    state:
      | PaymentStatus.Initiated
      | PaymentStatus.FundsHeld
      | PaymentStatus.SentToBiller,
    updatedBefore: Date,
    limit = 100,
  ): Promise<readonly PaymentRecord[]> {
    const result = await this.db.query<PaymentRow>(
      undefined,
      `${SELECT_PAYMENT} WHERE p.state = $1 AND p.updated_at <= $2
       ORDER BY p.updated_at ASC LIMIT $3`,
      [state, updatedBefore, limit],
    );
    return result.rows.map(toPaymentRecord);
  }

  async findDueUnknownRetries(
    asOf: Date,
    limit = 100,
  ): Promise<readonly PaymentRecord[]> {
    const result = await this.db.query<PaymentRow>(
      undefined,
      `${SELECT_PAYMENT} WHERE p.state = 'UNKNOWN' AND p.next_retry_at IS NOT NULL
         AND p.next_retry_at <= $1
       ORDER BY p.next_retry_at ASC LIMIT $2`,
      [asOf, limit],
    );
    return result.rows.map(toPaymentRecord);
  }
}
