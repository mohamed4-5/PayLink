import { describe, expect, it, vi } from 'vitest';
import { ConfigService } from '../../shared/config.service.js';
import { FeeService } from '../fees/fee.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import {
  FakeClockPort,
  InMemoryAuditPort,
  InMemoryBillerCatalogPort,
  InMemoryBillerGatewayPort,
  InMemoryFraudCheckPort,
  InMemoryIdempotencyPort,
  InMemoryPaymentRepositoryPort,
  InMemoryTransactionPort,
  InMemoryWalletPort,
} from '../payment-processing/fakes/in-memory-ports.js';
import { PaymentOrchestrator } from '../payment-processing/payment-orchestrator.js';
import {
  PaymentStateMachine,
  PaymentStatus,
} from '../payment-processing/payment-state-machine.js';
import { ReconciliationService } from './reconciliation.service.js';

describe('ReconciliationService', () => {
  it('detects FAILED_IN_FILE, MISSING, EXTRA, AMOUNT_MISMATCH, matched rows, and daily report', async () => {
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

    const daily = recon.getDailyReport('2026-12-18', 'ELECTROCO');
    expect(daily.fileCount).toBe(1);
    expect(daily.matchedCount).toBe(1);
    expect(daily.countsByType).toEqual({
      MISSING: 1,
      EXTRA: 1,
      AMOUNT_MISMATCH: 1,
      FAILED_IN_FILE: 1,
    });
  });

  it('resolves Unknown payments from settlement file to Completed or Refunded', async () => {
    const config = new ConfigService();
    const wallet = new InMemoryWalletPort();
    const billerGateway = new InMemoryBillerGatewayPort();
    const billerCatalog = new InMemoryBillerCatalogPort();
    const paymentRepo = new InMemoryPaymentRepositoryPort();
    const orchestrator = new PaymentOrchestrator(
      new PaymentStateMachine(),
      wallet,
      billerGateway,
      billerCatalog,
      new InMemoryIdempotencyPort(),
      new InMemoryAuditPort(),
      new InMemoryFraudCheckPort(),
      new FeeService(config),
      paymentRepo,
      new InMemoryTransactionPort(),
      new NotificationService(config),
      new FakeClockPort(new Date('2026-12-18T10:00:00Z')),
    );

    wallet.seedWallet('cust-recon', 50000n);
    billerCatalog.setService({
      billerCode: 'TOPUPNET',
      serviceCode: 'MOBILE_TOPUP',
      isActive: true,
      requireExactAmount: false,
    });
    billerGateway.setBillerBehavior('TOPUPNET', { status: 'UNKNOWN' });

    const pPaid = await orchestrator.processPayment({
      customerAccountId: 'cust-recon',
      idempotencyKey: 'recon-unk-1',
      billerCode: 'TOPUPNET',
      serviceCode: 'MOBILE_TOPUP',
      amountPiasters: 10000n,
      billFields: { phoneNumber: '01012345678' },
    });
    const pFail = await orchestrator.processPayment({
      customerAccountId: 'cust-recon',
      idempotencyKey: 'recon-unk-2',
      billerCode: 'TOPUPNET',
      serviceCode: 'MOBILE_TOPUP',
      amountPiasters: 5000n,
      billFields: { phoneNumber: '01012345678' },
    });

    expect(pPaid.payment.state).toBe(PaymentStatus.Unknown);
    expect(pFail.payment.state).toBe(PaymentStatus.Unknown);

    const recon = new ReconciliationService(undefined, undefined, orchestrator);
    const report = await recon.importAndReconcile(
      {
        billerCode: 'TOPUPNET',
        fileDate: '2026-12-18',
        rows: [
          {
            paymentReference: pPaid.payment.reference,
            billerReference: 'TOP-SET-1',
            amountPiasters: '10000',
            statusInFile: 'PAID',
          },
          {
            paymentReference: pFail.payment.reference,
            billerReference: null,
            amountPiasters: '5000',
            statusInFile: 'FAILED',
          },
        ],
      },
      [
        {
          id: pPaid.payment.id,
          reference: pPaid.payment.reference,
          billerCode: 'TOPUPNET',
          amountPiasters: 10000n,
          state: PaymentStatus.Unknown,
        },
        {
          id: pFail.payment.id,
          reference: pFail.payment.reference,
          billerCode: 'TOPUPNET',
          amountPiasters: 5000n,
          state: PaymentStatus.Unknown,
        },
      ],
      'finance-1',
    );

    expect(report.resolvedUnknowns).toHaveLength(2);
    expect(report.differences).toHaveLength(0);
    expect((await paymentRepo.findById(pPaid.payment.id))?.state).toBe(
      PaymentStatus.Completed,
    );
    expect((await paymentRepo.findById(pFail.payment.id))?.state).toBe(
      PaymentStatus.Refunded,
    );
    // Only pPaid (10000 + 150 fee = 10150) is charged; pFail (5000 + 100) hold is released
    const bal = await wallet.getBalance('cust-recon');
    expect(bal.availablePiasters).toBe(50000n - 10150n);
    expect(bal.heldPiasters).toBe(0n);
    vi.restoreAllMocks();
  });
});
