import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { PgExecutor } from '../../infrastructure/postgres/pg-transaction.js';
import { ConfigService } from '../config/config.service.js';
import type {
  FraudCheckContext,
  FraudCheckPort,
  FraudVerdict,
  TransactionContext,
} from '../payment-processing/ports.js';
import {
  buildFraudChain,
  type FraudFacts,
  type FraudLimits,
} from './fraud-rules.js';

export interface LimitsConfig {
  minPaymentPiasters: string;
  maxPaymentPiasters: string;
  dailyLimitBasicPiasters: string;
  dailyLimitVerifiedPiasters: string;
  velocityMaxPayments: number;
  velocityWindowMs: number;
  velocityBlockMs: number;
}

export function limitsFromConfig(c: LimitsConfig): FraudLimits {
  const big = (v: string, name: string) => {
    if (typeof v !== 'string' || !/^\d+$/.test(v))
      throw new Error(`${name} must be a piaster string`);
    return BigInt(v);
  };
  const int = (v: number, name: string) => {
    if (!Number.isInteger(v) || v <= 0)
      throw new Error(`${name} must be a positive integer`);
    return v;
  };
  const limits: FraudLimits = {
    minPaymentPiasters: big(c.minPaymentPiasters, 'minPaymentPiasters'),
    maxPaymentPiasters: big(c.maxPaymentPiasters, 'maxPaymentPiasters'),
    dailyLimitBasicPiasters: big(
      c.dailyLimitBasicPiasters,
      'dailyLimitBasicPiasters',
    ),
    dailyLimitVerifiedPiasters: big(
      c.dailyLimitVerifiedPiasters,
      'dailyLimitVerifiedPiasters',
    ),
    velocityMaxPayments: int(c.velocityMaxPayments, 'velocityMaxPayments'),
    velocityWindowMs: int(c.velocityWindowMs, 'velocityWindowMs'),
    velocityBlockMs: int(c.velocityBlockMs, 'velocityBlockMs'),
  };
  if (limits.minPaymentPiasters > limits.maxPaymentPiasters) {
    throw new Error('minPaymentPiasters must be <= maxPaymentPiasters');
  }
  return limits;
}

/**
 * FraudCheckPort adapter: loads the facts for the paying customer and runs the
 * chain. When the velocity rule fires it writes the temporary block inside the
 * same transaction, which the orchestrator commits with the Rejected payment.
 */
@Injectable()
export class FraudService implements FraudCheckPort {
  private readonly db: PgExecutor;

  constructor(
    database: DatabaseService,
    private readonly config: ConfigService,
  ) {
    this.db = new PgExecutor(database);
  }

  async evaluate(
    context: FraudCheckContext,
    tx?: TransactionContext,
  ): Promise<FraudVerdict> {
    const limits = limitsFromConfig(
      await this.config.get<LimitsConfig>('limits', tx),
    );
    const facts = await this.loadFacts(context, limits, tx);
    const verdict = buildFraudChain(limits).evaluate(
      { amountPiasters: context.amountPiasters, now: context.now },
      facts,
    );
    if (!verdict.passed && verdict.blockAccountUntil) {
      await this.db.query(
        tx,
        `UPDATE accounts SET blocked_until = $2 WHERE id = $1`,
        [context.customerAccountId, verdict.blockAccountUntil],
      );
      await this.db.query(
        tx,
        `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
         VALUES (NULL, 'ACCOUNT_TEMPORARILY_BLOCKED', 'ACCOUNT', $1, $2)`,
        [context.customerAccountId, verdict.reason ?? 'Velocity rule'],
      );
    }
    return verdict;
  }

  private async loadFacts(
    context: FraudCheckContext,
    limits: FraudLimits,
    tx?: TransactionContext,
  ): Promise<FraudFacts> {
    const account = await this.db.query<{
      status: 'ACTIVE' | 'BLOCKED';
      blocked_until: Date | null;
      verification_level: 'BASIC' | 'VERIFIED';
    }>(
      tx,
      `SELECT status, blocked_until, verification_level FROM accounts WHERE id = $1`,
      [context.customerAccountId],
    );
    const row = account.rows[0];
    if (!row) {
      return {
        accountStatus: 'BLOCKED',
        blockedUntil: null,
        verificationLevel: 'BASIC',
        spentTodayPiasters: 0n,
        paymentsInVelocityWindow: 0,
      };
    }
    // Requirements decision #1/#20: every payment that is not Rejected/Failed/Refunded
    // counts, and the day resets at midnight Africa/Cairo. The payment being
    // checked is still INITIATED and is excluded.
    const spent = await this.db.query<{ total: string }>(
      tx,
      `SELECT COALESCE(SUM(amount_piasters), 0)::text AS total FROM payments
       WHERE customer_account_id = $1
         AND state NOT IN ('REJECTED', 'FAILED', 'REFUNDED', 'INITIATED')
         AND created_at >= (date_trunc('day', $2::timestamptz AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo')`,
      [context.customerAccountId, context.now],
    );
    // Decision #5: every attempt counts, including the one being checked.
    const velocity = await this.db.query<{ n: string }>(
      tx,
      `SELECT COUNT(*)::text AS n FROM payments
       WHERE customer_account_id = $1 AND created_at > $2 AND created_at <= $3`,
      [
        context.customerAccountId,
        new Date(context.now.getTime() - limits.velocityWindowMs),
        context.now,
      ],
    );
    return {
      accountStatus: row.status,
      blockedUntil: row.blocked_until,
      verificationLevel: row.verification_level,
      spentTodayPiasters: BigInt(spent.rows[0].total),
      paymentsInVelocityWindow: Number(velocity.rows[0].n),
    };
  }
}
