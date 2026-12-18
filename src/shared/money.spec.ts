import { describe, expect, it } from 'vitest';
import { Money } from './money.js';

describe('Money', () => {
  it('parses EGP strings into exact integer piasters', () => {
    expect(Money.egp('0').toPiasters()).toBe(0n);
    expect(Money.egp('2.50').toPiasters()).toBe(250n);
    expect(Money.egp('10').toPiasters()).toBe(1000n);
    expect(Money.egp('10000.99').toPiasters()).toBe(1000099n);
    expect(Money.egp('-5.25').toPiasters()).toBe(-525n);
  });

  it('rejects invalid EGP or piaster strings', () => {
    expect(() => Money.egp('2.555')).toThrow();
    expect(() => Money.egp('abc')).toThrow();
    expect(() => Money.fromPiasters('12.3')).toThrow();
  });

  it('performs exact integer arithmetic with no floats', () => {
    const a = Money.egp('10.10');
    const b = Money.egp('2.20');
    expect(a.add(b).toEgpString()).toBe('12.30');
    expect(a.subtract(b).toEgpString()).toBe('7.90');
    expect(b.subtract(a).isNegative()).toBe(true);
    expect(a.negate().toPiasters()).toBe(-1010n);
    expect(Money.ZERO.isZero()).toBe(true);
    expect(a.compareTo(b)).toBe(1);
    expect(b.compareTo(a)).toBe(-1);
    expect(a.compareTo(Money.fromPiasters(1010n))).toBe(0);
    expect(a.equals(Money.fromPiasters(1010n))).toBe(true);
  });

  it('rounds percentages and basis points half-up to whole piasters', () => {
    // 1.5% of 100 piasters (1 EGP) = 1.5 -> rounds half-up to 2 piasters
    expect(Money.fromPiasters(100n).percent('1.5').toPiasters()).toBe(2n);
    // 1.5% of 10000 piasters (100 EGP) = 150 piasters
    expect(Money.egp('100').percent('1.5').toPiasters()).toBe(150n);
    // 40% (4000 bps) of 250 piasters = 100 piasters
    expect(Money.fromPiasters(250n).bps(4000).toPiasters()).toBe(100n);
    // 40% of 101 piasters = 40.4 -> 40 piasters
    expect(Money.fromPiasters(101n).bps(4000).toPiasters()).toBe(40n);
    // 50% of 1 piaster = 0.5 -> rounds half-up to 1 piaster
    expect(Money.fromPiasters(1n).bps(5000).toPiasters()).toBe(1n);
  });
});
