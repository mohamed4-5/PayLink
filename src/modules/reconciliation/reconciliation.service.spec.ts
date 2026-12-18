import { describe, expect, it } from 'vitest';
import { PaymentStatus } from '../payment-processing/payment-state-machine.js';
import { ReconciliationService } from './reconciliation.service.js';

describe('ReconciliationService', () => {
  it('detects FAILED_IN_FILE, MISSING, EXTRA, AMOUNT_MISMATCH, and matched rows', async () => {
    const recon = new ReconciliationService();
    const report = await recon.importAndReconcile(
      {
        billerCode: 'ELECTROCO',
        fileDate: '2026-12-18',
        rows: [
          { paymentReference: 'REF-OK', amountPiasters: '10000', statusInFile: 'PAID' },
          { paymentReference: 'REF-FAIL', amountPiasters: '5000', statusInFile: 'PAID' },
          { paymentReference: 'REF-MISMATCH', amountPiasters: '12000', statusInFile: 'PAID' },
          { paymentReference: 'REF-EXTRA', amountPiasters: '3000', statusInFile: 'PAID' },
        ],
      },
      [
        { id: '1', reference: 'REF-OK', billerCode: 'ELECTROCO', amountPiasters: 10000n, state: PaymentStatus.Completed },
        { id: '2', reference: 'REF-FAIL', billerCode: 'ELECTROCO', amountPiasters: 5000n, state: PaymentStatus.Failed },
        { id: '3', reference: 'REF-MISMATCH', billerCode: 'ELECTROCO', amountPiasters: 10000n, state: PaymentStatus.Completed },
        { id: '4', reference: 'REF-MISSING', billerCode: 'ELECTROCO', amountPiasters: 7000n, state: PaymentStatus.Completed },
      ],
      'finance-1',
    );

    expect(report.matchedCount).toBe(1);
    expect(report.differences.map((d) => d.diffType).sort()).toEqual([
      'AMOUNT_MISMATCH',
      'EXTRA',
      'FAILED_IN_FILE',
      'MISSING',
    ]);
    expect(recon.getReport(report.fileId).fileId).toBe(report.fileId);
  });
});
