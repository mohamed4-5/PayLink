import { describe, expect, it } from 'vitest';
import {
  compareSettlement,
  parseSettlementCsv,
  type PaymentSnapshot,
  type SettlementRow,
} from './reconciliation.js';

function payment(overrides: Partial<PaymentSnapshot>): PaymentSnapshot {
  return {
    id: 'p-1',
    reference: 'PAY-1',
    state: 'COMPLETED',
    amountPiasters: 35_000n,
    retriesExhausted: false,
    ...overrides,
  };
}

function row(overrides: Partial<SettlementRow>): SettlementRow {
  return {
    paymentReference: 'PAY-1',
    billerReference: 'B-1',
    amountPiasters: 35_000n,
    status: 'PAID',
    ...overrides,
  };
}

describe('compareSettlement', () => {
  it('reports nothing when the file matches PayLink exactly', () => {
    const result = compareSettlement([row({})], [payment({})]);
    expect(result.differences).toEqual([]);
    expect(result.resolutions).toEqual([]);
  });

  it('flags a payment the biller received but PayLink has as Failed (hard case 7)', () => {
    const result = compareSettlement(
      [row({})],
      [payment({ state: 'REFUNDED' })],
    );
    expect(result.differences).toEqual([
      expect.objectContaining({
        type: 'PAID_AT_BILLER_NOT_COMPLETED',
        paymentReference: 'PAY-1',
        paymentId: 'p-1',
      }),
    ]);
    expect(result.resolutions).toEqual([]);
  });

  it('flags rows that PayLink does not know', () => {
    const result = compareSettlement([row({ paymentReference: 'PAY-X' })], []);
    expect(result.differences[0].type).toBe('MISSING_AT_PAYLINK');
    expect(result.differences[0].paymentId).toBeNull();
  });

  it('flags amount mismatches', () => {
    const result = compareSettlement(
      [row({ amountPiasters: 34_000n })],
      [payment({})],
    );
    expect(result.differences[0]).toMatchObject({
      type: 'AMOUNT_MISMATCH',
      details: { fileAmountPiasters: '34000', paylinkAmountPiasters: '35000' },
    });
  });

  it('flags completed payments missing from the file', () => {
    const result = compareSettlement([], [payment({})]);
    expect(result.differences[0].type).toBe('MISSING_AT_BILLER');
  });

  it('flags a completed payment that the biller lists as failed', () => {
    const result = compareSettlement(
      [row({ status: 'FAILED' })],
      [payment({})],
    );
    expect(result.differences[0].type).toBe(
      'FAILED_AT_BILLER_COMPLETED_AT_PAYLINK',
    );
  });

  it('resolves an Unknown payment to Completed when the file lists it as paid', () => {
    const result = compareSettlement(
      [row({})],
      [payment({ state: 'UNKNOWN' })],
    );
    expect(result.resolutions).toEqual([
      {
        paymentId: 'p-1',
        reference: 'PAY-1',
        status: 'PAID',
        billerReference: 'B-1',
      },
    ]);
    expect(result.differences).toEqual([]);
  });

  it('resolves an Unknown payment to Failed when its retries are exhausted and the file does not list it', () => {
    const result = compareSettlement(
      [],
      [payment({ state: 'UNKNOWN', retriesExhausted: true })],
    );
    expect(result.resolutions).toEqual([
      expect.objectContaining({ paymentId: 'p-1', status: 'FAILED' }),
    ]);
  });

  it('keeps an Unknown payment waiting while retries are still pending', () => {
    const result = compareSettlement([], [payment({ state: 'UNKNOWN' })]);
    expect(result.resolutions).toEqual([]);
    expect(result.differences).toEqual([]);
  });

  it('resolves an Unknown payment to Failed when the file lists it as failed', () => {
    const result = compareSettlement(
      [row({ status: 'FAILED' })],
      [payment({ state: 'UNKNOWN' })],
    );
    expect(result.resolutions[0].status).toBe('FAILED');
  });
});

describe('parseSettlementCsv', () => {
  it('parses reference, biller reference, amount in EGP and status', () => {
    const rows = parseSettlementCsv(
      'payment_reference,biller_reference,amount_egp,status\nPAY-1,B-1,350.00,PAID\nPAY-2,,12.5,failed\n',
    );
    expect(rows).toEqual([
      {
        paymentReference: 'PAY-1',
        billerReference: 'B-1',
        amountPiasters: 35_000n,
        status: 'PAID',
      },
      {
        paymentReference: 'PAY-2',
        billerReference: null,
        amountPiasters: 1_250n,
        status: 'FAILED',
      },
    ]);
  });

  it('rejects a file with a bad header or bad row', () => {
    expect(() => parseSettlementCsv('a,b\n1,2')).toThrow(/header/);
    expect(() =>
      parseSettlementCsv(
        'payment_reference,biller_reference,amount_egp,status\nPAY-1,B,abc,PAID',
      ),
    ).toThrow(/line 2/);
  });
});
