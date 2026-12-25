import { describe, expect, it } from 'vitest';
import {
  buildFraudChain,
  DEFAULT_LIMITS,
  type FraudFacts,
} from './fraud-rules.js';

const now = new Date('2026-12-10T10:00:00.000Z');

function facts(overrides: Partial<FraudFacts> = {}): FraudFacts {
  return {
    accountStatus: 'ACTIVE',
    blockedUntil: null,
    verificationLevel: 'BASIC',
    spentTodayPiasters: 0n,
    paymentsInVelocityWindow: 1,
    ...overrides,
  };
}

const chain = buildFraudChain(DEFAULT_LIMITS);

describe('Fraud checks as a chain of responsibility', () => {
  it('passes a normal payment', () => {
    expect(chain.evaluate({ amountPiasters: 35_000n, now }, facts())).toEqual({
      passed: true,
    });
  });

  it('rejects a blocked account first', () => {
    const verdict = chain.evaluate(
      { amountPiasters: 35_000n, now },
      facts({ accountStatus: 'BLOCKED', spentTodayPiasters: 10_000_000n }),
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.ruleName).toBe('AccountBlockedRule');
  });

  it('rejects an account that is temporarily blocked by velocity', () => {
    const verdict = chain.evaluate(
      { amountPiasters: 35_000n, now },
      facts({ blockedUntil: new Date(now.getTime() + 60_000) }),
    );
    expect(verdict.ruleName).toBe('AccountBlockedRule');
  });

  it('ignores an expired temporary block', () => {
    const verdict = chain.evaluate(
      { amountPiasters: 35_000n, now },
      facts({ blockedUntil: new Date(now.getTime() - 1) }),
    );
    expect(verdict.passed).toBe(true);
  });

  it('rejects amounts below 5 EGP and above 10,000 EGP', () => {
    expect(
      chain.evaluate({ amountPiasters: 499n, now }, facts()).ruleName,
    ).toBe('AmountRangeRule');
    expect(
      chain.evaluate({ amountPiasters: 1_000_001n, now }, facts()).ruleName,
    ).toBe('AmountRangeRule');
    expect(chain.evaluate({ amountPiasters: 500n, now }, facts()).passed).toBe(
      true,
    );
    // 10,000 EGP is above the basic daily limit, so use a verified account here
    expect(
      chain.evaluate(
        { amountPiasters: 1_000_000n, now },
        facts({ verificationLevel: 'VERIFIED' }),
      ).passed,
    ).toBe(true);
  });

  it('applies the 5,000 EGP daily limit to basic accounts', () => {
    const verdict = chain.evaluate(
      { amountPiasters: 1_000n, now },
      facts({ spentTodayPiasters: 499_500n }),
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.ruleName).toBe('DailyLimitRule');
    expect(verdict.reason).toMatch(/daily limit/i);
  });

  it('applies the 30,000 EGP daily limit to verified accounts', () => {
    expect(
      chain.evaluate(
        { amountPiasters: 100_000n, now },
        facts({
          verificationLevel: 'VERIFIED',
          spentTodayPiasters: 1_000_000n,
        }),
      ).passed,
    ).toBe(true);
    expect(
      chain.evaluate(
        { amountPiasters: 100_000n, now },
        facts({
          verificationLevel: 'VERIFIED',
          spentTodayPiasters: 2_950_000n,
        }),
      ).ruleName,
    ).toBe('DailyLimitRule');
  });

  it('blocks the account for 10 minutes on the 6th payment within 60 seconds', () => {
    const verdict = chain.evaluate(
      { amountPiasters: 1_000n, now },
      facts({ paymentsInVelocityWindow: 6 }),
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.ruleName).toBe('VelocityRule');
    expect(verdict.blockAccountUntil?.toISOString()).toBe(
      '2026-12-10T10:10:00.000Z',
    );
  });

  it('allows exactly 5 payments within 60 seconds', () => {
    expect(
      chain.evaluate(
        { amountPiasters: 1_000n, now },
        facts({ paymentsInVelocityWindow: 5 }),
      ).passed,
    ).toBe(true);
  });

  it('lists the rules in order so new rules can be inserted', () => {
    expect(chain.ruleNames()).toEqual([
      'AccountBlockedRule',
      'AmountRangeRule',
      'VelocityRule',
      'DailyLimitRule',
    ]);
  });
});
