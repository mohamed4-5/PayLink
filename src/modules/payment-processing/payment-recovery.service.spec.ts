import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeClockPort,
  InMemoryAuditPort,
  InMemoryBillerGatewayPort,
  InMemoryPaymentRepositoryPort,
  InMemoryWalletPort,
} from './fakes/in-memory-ports.js';
import { PaymentRecoveryService } from './payment-recovery.service.js';
import { PaymentStatus } from './payment-state-machine.js';
import { PaymentModule } from './payment.module.js';
import {
  AUDIT_PORT,
  BILLER_GATEWAY_PORT,
  CLOCK_PORT,
  PAYMENT_REPOSITORY_PORT,
  PaymentNotFoundError,
  WALLET_PORT,
} from './ports.js';
import type { PaymentRecord } from './ports.js';

describe('PaymentRecoveryService', () => {
  let recoveryService: PaymentRecoveryService;
  let wallet: InMemoryWalletPort;
  let billerGateway: InMemoryBillerGatewayPort;
  let paymentRepo: InMemoryPaymentRepositoryPort;
  let audit: InMemoryAuditPort;
  let clock: FakeClockPort;

  const buildPayment = (
    overrides: Partial<PaymentRecord> &
      Pick<PaymentRecord, 'id' | 'reference' | 'state'>,
  ): PaymentRecord => {
    const now = clock.now();
    return {
      billerReference: null,
      customerAccountId: 'cust-rec',
      agentAccountId: null,
      billerCode: 'TOPUP_NET',
      serviceCode: 'MOBILE_TOPUP',
      billFields: {},
      amountPiasters: 5_000n,
      feePiasters: 0n,
      commissionPiasters: 0n,
      totalPiasters: 5_000n,
      failureReason: null,
      retryAttempt: 0,
      nextRetryAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  };

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        PaymentModule.forTesting({
          config: { recoveryBatchLimit: 2 },
        }),
      ],
    }).compile();

    recoveryService = moduleRef.get(PaymentRecoveryService);
    wallet = moduleRef.get(WALLET_PORT);
    billerGateway = moduleRef.get(BILLER_GATEWAY_PORT);
    paymentRepo = moduleRef.get(PAYMENT_REPOSITORY_PORT);
    audit = moduleRef.get(AUDIT_PORT);
    clock = moduleRef.get(CLOCK_PORT);
  });

  it('recovers FundsHeld with exact same reference and queries SentToBiller/Unknown in deterministic order respecting batch limit', async () => {
    wallet.seedWallet('cust-rec', 25_000n);
    const t0 = clock.now();

    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-held-1',
      reference: 'REF-HELD-1',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-held-1',
        reference: 'REF-HELD-1',
        state: PaymentStatus.FundsHeld,
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        createdAt: t0,
        updatedAt: t0,
      }),
    );

    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-sent-1',
      reference: 'REF-SENT-1',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-sent-1',
        reference: 'REF-SENT-1',
        state: PaymentStatus.SentToBiller,
        createdAt: t0,
        updatedAt: t0,
      }),
    );

    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-sent-2',
      reference: 'REF-SENT-2',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-sent-2',
        reference: 'REF-SENT-2',
        state: PaymentStatus.SentToBiller,
        createdAt: new Date(t0.getTime() + 1_000),
        updatedAt: new Date(t0.getTime() + 1_000),
      }),
    );

    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-sent-3',
      reference: 'REF-SENT-3',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-sent-3',
        reference: 'REF-SENT-3',
        state: PaymentStatus.SentToBiller,
        createdAt: new Date(t0.getTime() + 2_000),
        updatedAt: new Date(t0.getTime() + 2_000),
      }),
    );

    billerGateway.enqueuePayBehaviorForReference('REF-HELD-1', {
      status: 'PAID',
      billerReference: 'BLR-HELD-1',
    });
    billerGateway.enqueueQueryBehaviorForReference('REF-SENT-1', {
      status: 'FAILED',
      message: 'Refused at biller',
    });
    billerGateway.enqueueQueryBehaviorForReference('REF-SENT-2', {
      status: 'UNKNOWN',
    });

    const runAt = new Date(t0.getTime() + 35_000);
    const summary = await recoveryService.recoverStuckPayments(runAt);

    expect(summary.skippedDueToOverlap).toBe(false);
    expect(summary.resumedFundsHeldIds).toEqual(['pay-held-1']);
    // Limit = 2 -> only oldest 2 SentToBiller records processed first
    expect(summary.queriedSentToBillerIds).toEqual([
      'pay-sent-1',
      'pay-sent-2',
    ]);
    expect(billerGateway.getPayCalls()[0].reference).toBe('REF-HELD-1');
    expect((await paymentRepo.findById('pay-held-1'))?.state).toBe(
      PaymentStatus.Completed,
    );
    expect((await paymentRepo.findById('pay-sent-1'))?.state).toBe(
      PaymentStatus.Refunded,
    );

    const unknownPayment = await paymentRepo.findById('pay-sent-2');
    expect(unknownPayment?.state).toBe(PaymentStatus.Unknown);
    // Uses exact `asOf` (`runAt`) to schedule 5m delay (retry #1 -> index 1 after initial 0 -> wait: first entry to Unknown sets retryAttempt=0, nextRetryAt=runAt+60_000)
    expect(unknownPayment?.nextRetryAt).toEqual(
      new Date(runAt.getTime() + 60_000),
    );
    // pay-sent-3 still waiting for next batch
    expect((await paymentRepo.findById('pay-sent-3'))?.state).toBe(
      PaymentStatus.SentToBiller,
    );
  });

  it('schedules Unknown retries at 1m, 5m, 15m without polluting state history and never auto-refunds', async () => {
    wallet.seedWallet('cust-rec', 10_000n);
    const t0 = clock.now();
    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-unk-1',
      reference: 'REF-UNK-1',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-unk-1',
        reference: 'REF-UNK-1',
        state: PaymentStatus.Unknown,
        retryAttempt: 0,
        nextRetryAt: new Date(t0.getTime() + 60_000),
        createdAt: t0,
        updatedAt: t0,
      }),
    );

    billerGateway.setBillerBehavior('TOPUP_NET', { status: 'UNKNOWN' });

    // +1 min -> retryAttempt becomes 1, nextRetryAt = +5 min
    const t1 = new Date(t0.getTime() + 60_000);
    await recoveryService.recoverStuckPayments(t1);
    let p = await paymentRepo.findById('pay-unk-1');
    expect(p?.retryAttempt).toBe(1);
    expect(p?.nextRetryAt).toEqual(new Date(t1.getTime() + 5 * 60_000));

    // +5 min -> retryAttempt becomes 2, nextRetryAt = +15 min
    const t2 = new Date(t1.getTime() + 5 * 60_000);
    await recoveryService.recoverStuckPayments(t2);
    p = await paymentRepo.findById('pay-unk-1');
    expect(p?.retryAttempt).toBe(2);
    expect(p?.nextRetryAt).toEqual(new Date(t2.getTime() + 15 * 60_000));

    // +15 min -> retryAttempt becomes 3, nextRetryAt becomes null (awaiting reconciliation)
    const t3 = new Date(t2.getTime() + 15 * 60_000);
    await recoveryService.recoverStuckPayments(t3);
    p = await paymentRepo.findById('pay-unk-1');
    expect(p?.state).toBe(PaymentStatus.Unknown);
    expect(p?.retryAttempt).toBe(3);
    expect(p?.nextRetryAt).toBeNull();
    expect(wallet.getSnapshot('cust-rec').heldPiasters).toBe(5_000n);

    // No redundant Unknown -> Unknown entries added to stateHistory
    const history = await paymentRepo.getStateHistory('pay-unk-1');
    expect(history).toHaveLength(1);
    expect(history[0].toState).toBe(PaymentStatus.Unknown);
  });

  it('rejects stranded Initiated payments safely and guards against overlapping recovery runs', async () => {
    wallet.seedWallet('cust-rec', 10_000n);
    const t0 = clock.now();
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-init-1',
        reference: 'REF-INIT-1',
        state: PaymentStatus.Initiated,
        createdAt: t0,
        updatedAt: t0,
      }),
    );

    const single = await recoveryService.recoverPayment('pay-init-1');
    expect(single.state).toBe(PaymentStatus.Rejected);
    expect(
      audit.findByAction('RECOVERY_STRANDED_INITIATED_REJECTED'),
    ).toHaveLength(1);

    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-init-2',
        reference: 'REF-INIT-2',
        state: PaymentStatus.Initiated,
        createdAt: t0,
        updatedAt: t0,
      }),
    );
    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-slow-sent',
      reference: 'REF-SLOW-SENT',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-slow-sent',
        reference: 'REF-SLOW-SENT',
        state: PaymentStatus.SentToBiller,
        createdAt: t0,
        updatedAt: t0,
      }),
    );

    let resolveSlowQuery!: () => void;
    const slowQueryGate = new Promise<void>((resolve) => {
      resolveSlowQuery = resolve;
    });
    vi.spyOn(billerGateway, 'queryStatus').mockImplementationOnce(async () => {
      await slowQueryGate;
      return { status: 'PAID' };
    });

    const runAt = new Date(t0.getTime() + 40_000);
    const firstRunPromise = recoveryService.recoverStuckPayments(runAt);
    // Wait a microtask so first run enters in-flight query
    await Promise.resolve();
    const overlappingRun = await recoveryService.recoverStuckPayments(runAt);
    expect(overlappingRun.skippedDueToOverlap).toBe(true);

    resolveSlowQuery();
    const firstRun = await firstRunPromise;
    expect(firstRun.skippedDueToOverlap).toBe(false);
    expect(firstRun.rejectedInitiatedIds).toEqual(['pay-init-2']);
    expect(firstRun.queriedSentToBillerIds).toEqual(['pay-slow-sent']);
  });

  it('isolates batch item errors even when audit logging fails', async () => {
    wallet.seedWallet('cust-rec', 10_000n);
    const t0 = clock.now();

    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-bad-held',
      reference: 'REF-BAD-HELD',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-bad-held',
        reference: 'REF-BAD-HELD',
        state: PaymentStatus.FundsHeld,
        createdAt: t0,
        updatedAt: t0,
      }),
    );
    await wallet.holdFunds({
      accountId: 'cust-rec',
      paymentId: 'pay-good-held',
      reference: 'REF-GOOD-HELD',
      totalPiasters: 5_000n,
    });
    await paymentRepo.seedPayment(
      buildPayment({
        id: 'pay-good-held',
        reference: 'REF-GOOD-HELD',
        state: PaymentStatus.FundsHeld,
        createdAt: new Date(t0.getTime() + 1_000),
        updatedAt: new Date(t0.getTime() + 1_000),
      }),
    );

    vi.spyOn(audit, 'record').mockImplementation(async (entry) => {
      if (entry.action === 'RECOVERY_STEP_FAILED') {
        throw new Error('Audit DB down');
      }
    });
    vi.spyOn(billerGateway, 'pay').mockResolvedValueOnce({ status: 'PAID' });

    // Force an error before dispatch on the first FundsHeld item by making first findById fail once after listing
    const origFindById = paymentRepo.findById.bind(paymentRepo);
    vi.spyOn(paymentRepo, 'findById').mockImplementationOnce(async () => {
      throw new Error('Transient read failure');
    });
    vi.spyOn(paymentRepo, 'findById').mockImplementation(origFindById);

    const summary = await recoveryService.recoverStuckPayments(
      new Date(t0.getTime() + 40_000),
    );
    expect(summary.skippedOrFailedIds).toEqual(['pay-bad-held']);
    expect(summary.resumedFundsHeldIds).toEqual(['pay-good-held']);
    expect((await paymentRepo.findById('pay-good-held'))?.state).toBe(
      PaymentStatus.Completed,
    );

    await expect(
      recoveryService.recoverPayment('does-not-exist'),
    ).rejects.toThrow(PaymentNotFoundError);
  });
});
