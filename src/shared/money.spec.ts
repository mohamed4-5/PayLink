import { describe, expect, it } from 'vitest';
import {
  basisPointsOf,
  egpToPiasters,
  parsePiasters,
  piastersToEgp,
} from './money.js';

describe('money helpers', () => {
  it('computes basis points with half-up rounding', () => {
    expect(basisPointsOf(33_333n, 150n)).toBe(500n);
    expect(basisPointsOf(250n, 4000n)).toBe(100n);
    expect(basisPointsOf(1n, 4999n)).toBe(0n);
  });
  it('converts between EGP strings and piasters without floats', () => {
    expect(egpToPiasters('350.00')).toBe(35_000n);
    expect(egpToPiasters('2.5')).toBe(250n);
    expect(egpToPiasters('7')).toBe(700n);
    expect(piastersToEgp(35_250n)).toBe('352.50');
    expect(piastersToEgp(-5n)).toBe('-0.05');
    expect(() => egpToPiasters('1.234')).toThrow();
  });
  it('parses piaster strings strictly', () => {
    expect(parsePiasters('100')).toBe(100n);
    expect(() => parsePiasters('1.5')).toThrow();
    expect(() => parsePiasters(100)).toThrow();
  });
});
