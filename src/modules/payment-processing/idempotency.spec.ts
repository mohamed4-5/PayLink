import { describe, expect, it } from 'vitest';
import {
  IdempotencyHelper,
  canonicalRequestHash,
} from './idempotency.helper.js';

describe('Idempotent Payment Helper & Scoping', () => {
  it('computes identical SHA-256 hashes regardless of billFields key ordering', () => {
    const h1 = canonicalRequestHash({
      customerAccountId: 'cust-1',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      billFields: { meter: '12345', area: 'cairo' },
    });
    const h2 = canonicalRequestHash({
      customerAccountId: 'cust-1',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      billFields: { area: 'cairo', meter: '12345' },
    });
    expect(h1).toBe(h2);
  });

  it('scopes idempotency keys to customer account even when an agent submits', () => {
    const scope1 = IdempotencyHelper.scopeKey('cust-1', 'key-abc');
    const scope2 = IdempotencyHelper.scopeKey('cust-2', 'key-abc');
    expect(scope1).not.toBe(scope2);

    const decision = IdempotencyHelper.evaluateExisting({
      existingHash: 'hash-1',
      incomingHash: 'hash-1',
      paymentId: 'pay-1',
      expiresAt: new Date('2026-12-19T10:00:00Z'),
      now: new Date('2026-12-18T10:00:00Z'),
    });
    expect(decision).toEqual({ status: 'REPLAY', paymentId: 'pay-1' });
  });

  it('returns CONFLICT when same key is reused with a different payload before expiry', () => {
    const decision = IdempotencyHelper.evaluateExisting({
      existingHash: 'hash-1',
      incomingHash: 'hash-2',
      paymentId: 'pay-1',
      expiresAt: new Date('2026-12-19T10:00:00Z'),
      now: new Date('2026-12-18T10:00:00Z'),
    });
    expect(decision).toEqual({ status: 'CONFLICT', existingHash: 'hash-1' });
  });

  it('allows reusing the key after the 24-hour TTL has expired', () => {
    const decision = IdempotencyHelper.evaluateExisting({
      existingHash: 'hash-1',
      incomingHash: 'hash-2',
      paymentId: 'pay-1',
      expiresAt: new Date('2026-12-18T09:59:59Z'),
      now: new Date('2026-12-18T10:00:00Z'),
    });
    expect(decision).toEqual({ status: 'EXPIRED' });
  });

  it('returns IN_PROGRESS when record is reserved but payment is not attached yet', () => {
    const decision = IdempotencyHelper.evaluateExisting({
      existingHash: 'hash-1',
      incomingHash: 'hash-1',
      paymentId: null,
      expiresAt: new Date('2026-12-19T10:00:00Z'),
      now: new Date('2026-12-18T10:00:00Z'),
    });
    expect(decision).toEqual({ status: 'IN_PROGRESS' });
  });
});
