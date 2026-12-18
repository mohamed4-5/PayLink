import { describe, expect, it } from 'vitest';
import { ConfigService } from '../../shared/config.service.js';
import {
  AccountBlockedRule,
  AmountRangeRule,
  DailyLimitRule,
  FraudService,
  InMemoryFraudDataSource,
  VelocityRule,
} from './fraud.service.js';

describe('Fraud Checks (Chain of Responsibility)', () => {
  it('AmountRangeRule rejects below 5 EGP or above 10,000 EGP', async () => {
    const config = new ConfigService();
    const rule = new AmountRangeRule(config);
    const data = new InMemoryFraudDataSource();

    const tooLow = await rule.check({
      account: { id: 'a1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 499n,
      now: new Date('2026-12-18T10:00:00Z'),
      data,
    });
    expect(tooLow.passed).toBe(false);
    expect(tooLow.ruleName).toBe('AmountRangeRule');

    const tooHigh = await rule.check({
      account: { id: 'a1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 1000001n,
      now: new Date('2026-12-18T10:00:00Z'),
      data,
    });
    expect(tooHigh.passed).toBe(false);

    const ok = await rule.check({
      account: { id: 'a1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 500n,
      now: new Date('2026-12-18T10:00:00Z'),
      data,
    });
    expect(ok.passed).toBe(true);
  });

  it('AccountBlockedRule rejects permanently or temporarily blocked accounts', async () => {
    const rule = new AccountBlockedRule();
    const data = new InMemoryFraudDataSource();
    const now = new Date('2026-12-18T10:00:00Z');

    const tempBlocked = await rule.check({
      account: {
        id: 'a1',
        verificationLevel: 'BASIC',
        status: 'ACTIVE',
        blockedUntil: new Date('2026-12-18T10:05:00Z'),
      },
      amountPiasters: 1000n,
      now,
      data,
    });
    expect(tempBlocked.passed).toBe(false);
    expect(tempBlocked.ruleName).toBe('AccountBlockedRule');

    const expiredBlock = await rule.check({
      account: {
        id: 'a1',
        verificationLevel: 'BASIC',
        status: 'ACTIVE',
        blockedUntil: new Date('2026-12-18T09:59:59Z'),
      },
      amountPiasters: 1000n,
      now,
      data,
    });
    expect(expiredBlock.passed).toBe(true);
  });

  it('DailyLimitRule enforces 5,000 EGP BASIC / 30,000 EGP VERIFIED excluding fees and terminal failures', async () => {
    const config = new ConfigService();
    const data = new InMemoryFraudDataSource();
    const rule = new DailyLimitRule(config);
    const now = new Date('2026-12-18T10:00:00Z');

    data.seedAccount({ id: 'basic-1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null });
    data.setDailySpent('basic-1', 450000n); // 4,500 EGP already spent (bill amount only)

    const overBasic = await rule.check({
      account: { id: 'basic-1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 50001n, // 500.01 EGP -> over 5,000 EGP
      now,
      data,
    });
    expect(overBasic.passed).toBe(false);
    expect(overBasic.ruleName).toBe('DailyLimitRule');

    const exactBasic = await rule.check({
      account: { id: 'basic-1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 50000n, // exactly 5,000 EGP
      now,
      data,
    });
    expect(exactBasic.passed).toBe(true);

    const verified = await rule.check({
      account: { id: 'basic-1', verificationLevel: 'VERIFIED', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 1000000n, // 10,000 EGP OK under 30,000 EGP
      now,
      data,
    });
    expect(verified.passed).toBe(true);
  });

  it('VelocityRule blocks account for 10 min on >5 attempts in 60s and rejects triggering attempt', async () => {
    const config = new ConfigService();
    const data = new InMemoryFraudDataSource();
    const rule = new VelocityRule(config);
    const now = new Date('2026-12-18T10:00:00Z');

    data.seedAccount({ id: 'cust-1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null });
    // 5 prior attempts within the last 60s -> 6th attempt triggers block
    data.setRecentAttempts('cust-1', 5);

    const verdict = await rule.check({
      account: { id: 'cust-1', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null },
      amountPiasters: 1000n,
      now,
      data,
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.ruleName).toBe('VelocityRule');
    expect(verdict.blockAccountUntil?.getTime()).toBe(now.getTime() + 10 * 60_000);
  });

  it('FraudService chains all 4 rules in order and writes blockAccountUntil on velocity hit', async () => {
    const config = new ConfigService();
    const data = new InMemoryFraudDataSource();
    data.seedAccount({ id: 'cust-2', verificationLevel: 'BASIC', status: 'ACTIVE', blockedUntil: null });
    data.setRecentAttempts('cust-2', 5);

    const fraudService = new FraudService(config, data);
    const now = new Date('2026-12-18T12:00:00Z');
    const verdict = await fraudService.evaluate({
      customerAccountId: 'cust-2',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 5000n,
      now,
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.ruleName).toBe('VelocityRule');
    expect(verdict.blockAccountUntil).toEqual(new Date('2026-12-18T12:10:00Z'));

    // Subsequent call within 10 minutes fails at AccountBlockedRule
    const nextVerdict = await fraudService.evaluate({
      customerAccountId: 'cust-2',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 5000n,
      now: new Date('2026-12-18T12:02:00Z'),
    });
    expect(nextVerdict.passed).toBe(false);
    expect(nextVerdict.ruleName).toBe('AccountBlockedRule');
  });
});
