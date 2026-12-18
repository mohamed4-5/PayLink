import { describe, expect, it } from 'vitest';
import {
  FeePolicy,
  DEFAULT_FEE_RULES,
  type FeeRulesConfig,
} from './fee-policy.js';

const at = new Date('2026-12-10T10:00:00.000Z');

function policy(overrides: Partial<FeeRulesConfig> = {}): FeePolicy {
  return FeePolicy.fromConfig({ ...DEFAULT_FEE_RULES, ...overrides });
}

describe('FeePolicy (section 2.6 fee rules)', () => {
  it('charges a fixed 2.50 EGP for electricity', () => {
    const quote = policy().quote({
      billerCode: 'ELECTRO_CO',
      category: 'ELECTRICITY',
      amountPiasters: 35_000n,
      hasAgent: false,
      at,
    });
    expect(quote.feePiasters).toBe(250n);
    expect(quote.totalPiasters).toBe(35_250n);
    expect(quote.commissionPiasters).toBe(0n);
  });

  it('charges a fixed 2.50 EGP for water', () => {
    const quote = policy().quote({
      billerCode: 'AQUA_CO',
      category: 'WATER',
      amountPiasters: 12_345n,
      hasAgent: false,
      at,
    });
    expect(quote.feePiasters).toBe(250n);
  });

  it('charges 1.5% for mobile top-up, rounded half-up to the piaster', () => {
    // 1.5% of 333.33 EGP = 4.99995 EGP -> 500 piasters
    const quote = policy().quote({
      billerCode: 'TOPUP_NET',
      category: 'MOBILE',
      amountPiasters: 33_333n,
      hasAgent: false,
      at,
    });
    expect(quote.feePiasters).toBe(500n);
  });

  it('applies the 1 EGP minimum to small mobile top-ups', () => {
    const quote = policy().quote({
      billerCode: 'TOPUP_NET',
      category: 'MOBILE',
      amountPiasters: 1_000n,
      hasAgent: false,
      at,
    });
    expect(quote.feePiasters).toBe(100n);
  });

  it('charges 2 EGP for internet bills up to 200 EGP (inclusive)', () => {
    const quote = policy().quote({
      billerCode: 'NET_CO',
      category: 'INTERNET',
      amountPiasters: 20_000n,
      hasAgent: false,
      at,
    });
    expect(quote.feePiasters).toBe(200n);
  });

  it('charges 4 EGP for internet bills above 200 EGP', () => {
    const quote = policy().quote({
      billerCode: 'NET_CO',
      category: 'INTERNET',
      amountPiasters: 20_001n,
      hasAgent: false,
      at,
    });
    expect(quote.feePiasters).toBe(400n);
  });

  it('waives the fee for the promoted biller inside the promotion window', () => {
    const quote = policy({
      promotion: {
        billerCode: 'ELECTRO_CO',
        startsAt: '2026-12-01T00:00:00.000Z',
        endsAt: '2026-12-31T23:59:59.000Z',
      },
    }).quote({
      billerCode: 'ELECTRO_CO',
      category: 'ELECTRICITY',
      amountPiasters: 35_000n,
      hasAgent: true,
      at,
    });
    expect(quote.feePiasters).toBe(0n);
    expect(quote.commissionPiasters).toBe(0n);
    expect(quote.totalPiasters).toBe(35_000n);
  });

  it('does not waive the fee outside the promotion window or for other billers', () => {
    const p = policy({
      promotion: {
        billerCode: 'ELECTRO_CO',
        startsAt: '2026-11-01T00:00:00.000Z',
        endsAt: '2026-11-30T23:59:59.000Z',
      },
    });
    expect(
      p.quote({
        billerCode: 'ELECTRO_CO',
        category: 'ELECTRICITY',
        amountPiasters: 35_000n,
        hasAgent: false,
        at,
      }).feePiasters,
    ).toBe(250n);
    expect(
      p.quote({
        billerCode: 'AQUA_CO',
        category: 'WATER',
        amountPiasters: 35_000n,
        hasAgent: false,
        at: new Date('2026-11-10T00:00:00.000Z'),
      }).feePiasters,
    ).toBe(250n);
  });

  it('pays the agent 40% of the service fee', () => {
    const quote = policy().quote({
      billerCode: 'ELECTRO_CO',
      category: 'ELECTRICITY',
      amountPiasters: 35_000n,
      hasAgent: true,
      at,
    });
    expect(quote.commissionPiasters).toBe(100n);
  });

  it('rejects an unknown category instead of guessing a fee', () => {
    expect(() =>
      policy().quote({
        billerCode: 'X',
        category: 'GAS',
        amountPiasters: 1_000n,
        hasAgent: false,
        at,
      }),
    ).toThrow(/No fee rule/);
  });

  it('rejects invalid configuration', () => {
    expect(() =>
      FeePolicy.fromConfig({
        ...DEFAULT_FEE_RULES,
        byCategory: {
          WATER: { type: 'PERCENTAGE', rateBps: -1, minFeePiasters: '0' },
        },
      }),
    ).toThrow();
  });
});
