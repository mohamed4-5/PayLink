import { Injectable, Optional } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import {
  ConfigService,
  type LimitsConfig,
  type VelocityConfig,
} from '../../shared/config.service.js';
import { Money } from '../../shared/money.js';
import type {
  FraudCheckContext,
  FraudCheckPort,
  FraudVerdict,
} from '../payment-processing/ports.js';

export interface FraudAccountSnapshot {
  readonly id: string;
  readonly verificationLevel: 'BASIC' | 'VERIFIED';
  readonly status: 'ACTIVE' | 'BLOCKED';
  readonly blockedUntil: Date | null;
}

export interface FraudDataSource {
  getAccount(accountId: string): Promise<FraudAccountSnapshot | null>;
  getDailyBillAmountSpent(accountId: string, since: Date): Promise<bigint>;
  countRecentAttempts(accountId: string, since: Date): Promise<number>;
  blockAccount(accountId: string, until: Date): Promise<void>;
}

export class InMemoryFraudDataSource implements FraudDataSource {
  private readonly accounts = new Map<string, FraudAccountSnapshot>();
  private readonly dailySpent = new Map<string, bigint>();
  private readonly recentAttempts = new Map<string, number>();

  seedAccount(account: FraudAccountSnapshot): void {
    this.accounts.set(account.id, { ...account });
  }

  setDailySpent(accountId: string, amountPiasters: bigint): void {
    this.dailySpent.set(accountId, amountPiasters);
  }

  setRecentAttempts(accountId: string, count: number): void {
    this.recentAttempts.set(accountId, count);
  }

  async getAccount(accountId: string): Promise<FraudAccountSnapshot | null> {
    return this.accounts.get(accountId) ?? null;
  }

  async getDailyBillAmountSpent(accountId: string): Promise<bigint> {
    return this.dailySpent.get(accountId) ?? 0n;
  }

  async countRecentAttempts(accountId: string): Promise<number> {
    return this.recentAttempts.get(accountId) ?? 0;
  }

  async blockAccount(accountId: string, until: Date): Promise<void> {
    const existing = this.accounts.get(accountId);
    if (existing) {
      this.accounts.set(accountId, { ...existing, blockedUntil: until });
    }
  }
}

@Injectable()
export class PostgresFraudDataSource implements FraudDataSource {
  constructor(private readonly database: DatabaseService) {}

  async getAccount(accountId: string): Promise<FraudAccountSnapshot | null> {
    const result = await this.database.query<{
      id: string;
      verification_level: 'BASIC' | 'VERIFIED';
      status: 'ACTIVE' | 'BLOCKED';
      blocked_until: Date | null;
    }>(
      `SELECT id, verification_level, status, blocked_until FROM accounts WHERE id = $1 LIMIT 1`,
      [accountId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      verificationLevel: row.verification_level,
      status: row.status,
      blockedUntil: row.blocked_until ? new Date(row.blocked_until) : null,
    };
  }

  async getDailyBillAmountSpent(accountId: string, since: Date): Promise<bigint> {
    // Exclude fees (amount_piasters only) and terminal non-counting states.
    const result = await this.database.query<{ total: string }>(
      `
        SELECT COALESCE(SUM(amount_piasters), 0)::text AS total
        FROM payments
        WHERE customer_account_id = $1
          AND created_at >= $2
          AND state NOT IN ('REJECTED', 'FAILED', 'REFUNDED')
      `,
      [accountId, since],
    );
    return BigInt(result.rows[0]?.total ?? '0');
  }

  async countRecentAttempts(accountId: string, since: Date): Promise<number> {
    // All attempts including REJECTED count toward velocity.
    const result = await this.database.query<{ cnt: string }>(
      `
        SELECT COUNT(*)::text AS cnt
        FROM payments
        WHERE customer_account_id = $1
          AND created_at >= $2
      `,
      [accountId, since],
    );
    return Number(result.rows[0]?.cnt ?? '0');
  }

  async blockAccount(accountId: string, until: Date): Promise<void> {
    await this.database.query(
      `UPDATE accounts SET blocked_until = $2 WHERE id = $1`,
      [accountId, until],
    );
  }
}

export interface FraudRuleContext {
  readonly account: FraudAccountSnapshot;
  readonly amountPiasters: bigint;
  readonly now: Date;
  readonly data: FraudDataSource;
}

export abstract class FraudRule {
  private next: FraudRule | null = null;

  setNext(rule: FraudRule): FraudRule {
    this.next = rule;
    return rule;
  }

  async check(ctx: FraudRuleContext): Promise<FraudVerdict> {
    const verdict = await this.evaluate(ctx);
    if (!verdict.passed) {
      return verdict;
    }
    if (this.next) {
      return this.next.check(ctx);
    }
    return { passed: true };
  }

  protected abstract evaluate(ctx: FraudRuleContext): Promise<FraudVerdict>;
}

export class AmountRangeRule extends FraudRule {
  constructor(private readonly configService: ConfigService) {
    super();
  }

  protected async evaluate(ctx: FraudRuleContext): Promise<FraudVerdict> {
    const limits = await this.configService.get<LimitsConfig>('limits');
    const min = Money.fromPiasters(limits.singleMinPiasters);
    const max = Money.fromPiasters(limits.singleMaxPiasters);
    const amount = Money.fromPiasters(ctx.amountPiasters);

    if (amount.compareTo(min) < 0) {
      return {
        passed: false,
        ruleName: 'AmountRangeRule',
        reason: `Amount ${amount.toEgpString()} EGP is below minimum ${min.toEgpString()} EGP`,
      };
    }
    if (amount.compareTo(max) > 0) {
      return {
        passed: false,
        ruleName: 'AmountRangeRule',
        reason: `Amount ${amount.toEgpString()} EGP exceeds maximum single payment ${max.toEgpString()} EGP`,
      };
    }
    return { passed: true };
  }
}

export class AccountBlockedRule extends FraudRule {
  protected async evaluate(ctx: FraudRuleContext): Promise<FraudVerdict> {
    if (ctx.account.status === 'BLOCKED') {
      return {
        passed: false,
        ruleName: 'AccountBlockedRule',
        reason: 'Account is blocked by support',
      };
    }
    if (
      ctx.account.blockedUntil !== null &&
      ctx.account.blockedUntil.getTime() > ctx.now.getTime()
    ) {
      return {
        passed: false,
        ruleName: 'AccountBlockedRule',
        reason: `Account is temporarily blocked until ${ctx.account.blockedUntil.toISOString()}`,
      };
    }
    return { passed: true };
  }
}

export class DailyLimitRule extends FraudRule {
  constructor(private readonly configService: ConfigService) {
    super();
  }

  protected async evaluate(ctx: FraudRuleContext): Promise<FraudVerdict> {
    const limits = await this.configService.get<LimitsConfig>('limits');
    const limitMoney = Money.fromPiasters(
      ctx.account.verificationLevel === 'VERIFIED'
        ? limits.dailyVerifiedPiasters
        : limits.dailyBasicPiasters,
    );
    const startOfDay = getStartOfDayInTimezone(ctx.now, limits.timezone);
    const alreadySpent = await ctx.data.getDailyBillAmountSpent(
      ctx.account.id,
      startOfDay,
    );
    const projected = Money.fromPiasters(alreadySpent + ctx.amountPiasters);

    if (projected.compareTo(limitMoney) > 0) {
      return {
        passed: false,
        ruleName: 'DailyLimitRule',
        reason: `Daily limit exceeded (${limitMoney.toEgpString()} EGP for ${ctx.account.verificationLevel} account)`,
      };
    }
    return { passed: true };
  }
}

export class VelocityRule extends FraudRule {
  constructor(private readonly configService: ConfigService) {
    super();
  }

  protected async evaluate(ctx: FraudRuleContext): Promise<FraudVerdict> {
    const velocity = await this.configService.get<VelocityConfig>('velocity');
    const since = new Date(ctx.now.getTime() - velocity.windowSeconds * 1000);
    const priorAttempts = await ctx.data.countRecentAttempts(
      ctx.account.id,
      since,
    );

    // Current attempt counts toward velocity: > maxAttempts triggers block.
    if (priorAttempts + 1 > velocity.maxAttempts) {
      const blockUntil = new Date(
        ctx.now.getTime() + velocity.blockDurationMinutes * 60_000,
      );
      return {
        passed: false,
        ruleName: 'VelocityRule',
        reason: `Velocity limit exceeded (more than ${velocity.maxAttempts} attempts in ${velocity.windowSeconds}s); blocked for ${velocity.blockDurationMinutes} minutes`,
        blockAccountUntil: blockUntil,
      };
    }
    return { passed: true };
  }
}

export function getStartOfDayInTimezone(date: Date, timeZone: string): Date {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const datePart = formatter.format(date); // YYYY-MM-DD
  const [year, month, day] = datePart.split('-').map(Number);

  // Determine timezone offset at noon UTC on that date (handles DST transitions)
  const noonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const tzParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(noonUtc);
  const getPart = (type: string) =>
    Number(tzParts.find((p) => p.type === type)?.value ?? '0');
  const localAsUtc = Date.UTC(
    getPart('year'),
    getPart('month') - 1,
    getPart('day'),
    getPart('hour') % 24,
    getPart('minute'),
    getPart('second'),
  );
  const offsetMs = localAsUtc - noonUtc.getTime();
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - offsetMs);
}

export const FRAUD_DATA_SOURCE = Symbol('FRAUD_DATA_SOURCE');

@Injectable()
export class FraudService implements FraudCheckPort {
  private readonly chain: FraudRule;
  private readonly dataSource: FraudDataSource;

  constructor(
    configService: ConfigService,
    @Optional() dataSource?: FraudDataSource,
  ) {
    this.dataSource = dataSource ?? new InMemoryFraudDataSource();
    const amountRange = new AmountRangeRule(configService);
    const blocked = new AccountBlockedRule();
    const dailyLimit = new DailyLimitRule(configService);
    const velocity = new VelocityRule(configService);
    amountRange.setNext(blocked).setNext(dailyLimit).setNext(velocity);
    this.chain = amountRange;
  }

  async evaluate(context: FraudCheckContext): Promise<FraudVerdict> {
    const account = await this.dataSource.getAccount(context.customerAccountId);
    if (!account) {
      return {
        passed: false,
        ruleName: 'AccountLookup',
        reason: 'Customer account not found',
      };
    }

    const verdict = await this.chain.check({
      account,
      amountPiasters: context.amountPiasters,
      now: context.now,
      data: this.dataSource,
    });

    if (!verdict.passed && verdict.blockAccountUntil) {
      await this.dataSource.blockAccount(
        account.id,
        verdict.blockAccountUntil,
      );
    }

    return verdict;
  }
}
