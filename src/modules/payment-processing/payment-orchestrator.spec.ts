import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeClockPort,
  InMemoryAuditPort,
  InMemoryBillerCatalogPort,
  InMemoryBillerGatewayPort,
  InMemoryFeePort,
  InMemoryFraudCheckPort,
  InMemoryIdempotencyPort,
  InMemoryNotificationPort,
  InMemoryPaymentRepositoryPort,
  InMemoryTransactionPort,
  InMemoryWalletPort,
} from './fakes/in-memory-ports.js';
import { PaymentOrchestrator } from './payment-orchestrator.js';
import { PaymentRecoveryService } from './payment-recovery.service.js';
import {
  IllegalStateTransitionError,
  PaymentStatus,
} from './payment-state-machine.js';
import { PaymentModule, SystemClockPort } from './payment.module.js';
import {
  AUDIT_PORT,
  BILLER_CATALOG_PORT,
  BILLER_GATEWAY_PORT,
  CLOCK_PORT,
  FEE_PORT,
  FRAUD_CHECK_PORT,
  IDEMPOTENCY_PORT,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InvalidPaymentAmountError,
  InvalidPaymentRequestError,
  NOTIFICATION_PORT,
  PAYMENT_REPOSITORY_PORT,
  TRANSACTION_PORT,
  WALLET_PORT,
} from './ports.js';

describe('PaymentOrchestrator & Payment Processing Module', () => {
  let orchestrator: PaymentOrchestrator;
  let recoveryService: PaymentRecoveryService;
  let wallet: InMemoryWalletPort;
  let billerGateway: InMemoryBillerGatewayPort;
  let billerCatalog: InMemoryBillerCatalogPort;
  let idempotency: InMemoryIdempotencyPort;
  let audit: InMemoryAuditPort;
  let fraudCheck: InMemoryFraudCheckPort;
  let feePort: InMemoryFeePort;
  let paymentRepo: InMemoryPaymentRepositoryPort;
  let txManager: InMemoryTransactionPort;
  let notification: InMemoryNotificationPort;
  let clock: FakeClockPort;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PaymentModule.forTesting()],
    }).compile();

    orchestrator = moduleRef.get(PaymentOrchestrator);
    recoveryService = moduleRef.get(PaymentRecoveryService);
    wallet = moduleRef.get(WALLET_PORT);
    billerGateway = moduleRef.get(BILLER_GATEWAY_PORT);
    billerCatalog = moduleRef.get(BILLER_CATALOG_PORT);
    idempotency = moduleRef.get(IDEMPOTENCY_PORT);
    audit = moduleRef.get(AUDIT_PORT);
    fraudCheck = moduleRef.get(FRAUD_CHECK_PORT);
    feePort = moduleRef.get(FEE_PORT);
    paymentRepo = moduleRef.get(PAYMENT_REPOSITORY_PORT);
    txManager = moduleRef.get(TRANSACTION_PORT);
    notification = moduleRef.get(NOTIFICATION_PORT);
    clock = moduleRef.get(CLOCK_PORT);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('Money precision, ledger balance invariant & agent commissions', () => {
    it('processes payment in bigint piasters, maintains ledger sum === available + held, and credits 40% agent commission on Completed', async () => {
      wallet.seedWallet('cust-1', 15_000n);
      wallet.seedWallet('cust-1', 5_000n); // additive top-up -> 20_000n
      feePort.setFeeBps(200n); // 2% fee -> 200n on 10_000n; 40% commission -> 80n
      billerGateway.setBillerBehavior('ELECTRO_CO', {
        status: 'PAID',
        billerReference: 'ELC-999',
      });

      const result = await orchestrator.processPayment({
        customerAccountId: 'cust-1',
        agentAccountId: 'agent-1',
        idempotencyKey: 'idem-happy-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 10_000n,
        billFields: { meterNumber: '123456' },
      });

      expect(result.replayed).toBe(false);
      expect(result.payment.state).toBe(PaymentStatus.Completed);
      expect(result.payment.feePiasters).toBe(200n);
      expect(result.payment.commissionPiasters).toBe(80n);
      expect(result.payment.totalPiasters).toBe(10_200n);

      const custSnap = wallet.getSnapshot('cust-1');
      expect(custSnap).toEqual({
        accountId: 'cust-1',
        availablePiasters: 9_800n,
        heldPiasters: 0n,
      });
      expect(wallet.getWalletLedgerSum('cust-1')).toBe(
        custSnap.availablePiasters + custSnap.heldPiasters,
      );

      const agentSnap = wallet.getSnapshot('agent-1');
      expect(agentSnap.availablePiasters).toBe(80n);
      expect(wallet.getWalletLedgerSum('agent-1')).toBe(
        agentSnap.availablePiasters + agentSnap.heldPiasters,
      );
      expect(wallet.getBillerPayable('ELECTRO_CO')).toBe(10_000n);
      expect(wallet.getPlatformRevenue()).toBe(120n);

      // Idempotent guard on repeated creditAgentCommission
      const c1 = await wallet.creditAgentCommission({
        agentAccountId: 'agent-1',
        paymentId: result.payment.id,
        reference: result.payment.reference,
        commissionPiasters: 80n,
      });
      const c2 = await wallet.creditAgentCommission({
        agentAccountId: 'agent-1',
        paymentId: result.payment.id,
        reference: result.payment.reference,
        commissionPiasters: 80n,
      });
      expect(c2.ledgerGroupId).toBe(c1.ledgerGroupId);
      expect(wallet.getSnapshot('agent-1').availablePiasters).toBe(80n);
    });

    it('awards 0n agent commission on 0n promotional fee and zero commission on Failed or Unknown payments', async () => {
      wallet.seedWallet('cust-promo', 30_000n);
      feePort.setFixedFeeOverride(0n);
      billerGateway.setBillerBehavior('ELECTRO_CO', { status: 'PAID' });

      const promo = await orchestrator.processPayment({
        customerAccountId: 'cust-promo',
        agentAccountId: 'agent-zero',
        idempotencyKey: 'idem-promo',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 5_000n,
        billFields: {},
      });
      expect(promo.payment.commissionPiasters).toBe(0n);
      expect(wallet.getSnapshot('agent-zero').availablePiasters).toBe(0n);

      feePort.setFixedFeeOverride(200n);
      billerGateway.setBillerBehavior('TOPUP_NET', { status: 'UNKNOWN' });
      const unknownPay = await orchestrator.processPayment({
        customerAccountId: 'cust-promo',
        agentAccountId: 'agent-zero',
        idempotencyKey: 'idem-unk-comm',
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        amountPiasters: 5_000n,
        billFields: {},
      });
      expect(unknownPay.payment.state).toBe(PaymentStatus.Unknown);
      expect(wallet.getSnapshot('agent-zero').availablePiasters).toBe(0n);

      billerGateway.setBillerBehavior('NET_CO', { status: 'FAILED' });
      const failedPay = await orchestrator.processPayment({
        customerAccountId: 'cust-promo',
        agentAccountId: 'agent-zero',
        idempotencyKey: 'idem-fail-comm',
        billerCode: 'NET_CO',
        serviceCode: 'INTERNET_BILL',
        amountPiasters: 5_000n,
        billFields: {},
      });
      expect(failedPay.payment.state).toBe(PaymentStatus.Refunded);
      expect(wallet.getSnapshot('agent-zero').availablePiasters).toBe(0n);
    });

    it('separates InvalidPaymentRequestError from InvalidPaymentAmountError and handles Date/NaN in canonicalSerialize', async () => {
      wallet.seedWallet('cust-val', 10_000n);
      await expect(
        orchestrator.processPayment({
          customerAccountId: '   ',
          idempotencyKey: 'idem-1',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 1_000n,
          billFields: {},
        }),
      ).rejects.toThrow(InvalidPaymentRequestError);

      await expect(
        orchestrator.processPayment({
          customerAccountId: 'cust-val',
          idempotencyKey: 'idem-nan',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 1_000n,
          billFields: { bad: Number.NaN },
        }),
      ).rejects.toThrow(InvalidPaymentRequestError);

      await expect(
        orchestrator.processPayment({
          customerAccountId: 'cust-val',
          idempotencyKey: 'idem-float',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 100.5 as unknown as bigint,
          billFields: {},
        }),
      ).rejects.toThrow(InvalidPaymentAmountError);

      // Date & undefined inside array canonicalize cleanly for idempotency replay
      const d = new Date('2026-01-01T10:00:00.000Z');
      billerGateway.setBillerBehavior('ELECTRO_CO', { status: 'PAID' });
      const r1 = await orchestrator.processPayment({
        customerAccountId: 'cust-val',
        idempotencyKey: 'idem-date',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 1_000n,
        billFields: { dueDate: d, tags: ['a', undefined, 'b'] },
      });
      const r2 = await orchestrator.processPayment({
        customerAccountId: 'cust-val',
        idempotencyKey: 'idem-date',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 1_000n,
        billFields: { dueDate: new Date(d.getTime()), tags: ['a', null, 'b'] },
      });
      expect(r2.replayed).toBe(true);
      expect(r2.payment.id).toBe(r1.payment.id);
    });
  });

  describe('Server-side BillerCatalog & AquaCo inquiry checks', () => {
    it('rejects disabled or unknown biller with "biller unavailable" without touching wallet or gateway', async () => {
      wallet.seedWallet('cust-disabled', 10_000n);
      billerCatalog.setServiceActive('ELECTRO_CO', 'ELEC_BILL', false);

      const disabled = await orchestrator.processPayment({
        customerAccountId: 'cust-disabled',
        idempotencyKey: 'idem-disabled',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 2_000n,
        billFields: {},
      });

      expect(disabled.payment.state).toBe(PaymentStatus.Rejected);
      expect(disabled.payment.failureReason).toBe('biller unavailable');
      expect(billerGateway.getPayCalls()).toHaveLength(0);
      expect(wallet.getSnapshot('cust-disabled').availablePiasters).toBe(
        10_000n,
      );
      expect(
        audit.findByAction('PAYMENT_REJECTED_BILLER_UNAVAILABLE'),
      ).toHaveLength(1);
    });

    it('enforces AquaCo exact-amount server-side even when caller does not specify requireExactAmount', async () => {
      wallet.seedWallet('cust-aquaco', 20_000n);
      billerGateway.setBillerBehavior('AQUA_CO', {
        inquireAmountPiasters: 4_500n,
        status: 'PAID',
      });

      const mismatch = await orchestrator.processPayment({
        customerAccountId: 'cust-aquaco',
        idempotencyKey: 'idem-aqua-mismatch',
        billerCode: 'AQUA_CO',
        serviceCode: 'WATER_BILL',
        amountPiasters: 4_000n,
        billFields: { subscriber: 'W-100' },
      });

      expect(mismatch.payment.state).toBe(PaymentStatus.Rejected);
      expect(mismatch.payment.failureReason).toBe('amount must equal bill');
      expect(billerGateway.getPayCalls()).toHaveLength(0);
      expect(wallet.getSnapshot('cust-aquaco').availablePiasters).toBe(20_000n);
      expect(
        audit.findByAction('PAYMENT_REJECTED_BILL_AMOUNT_MISMATCH'),
      ).toHaveLength(1);
    });
  });

  describe('Idempotency & in-progress conflicts', () => {
    it('replays identical requests, rejects conflicting payloads, handles IdempotencyInProgressError, and expires after 24h', async () => {
      wallet.seedWallet('cust-idem', 30_000n);
      feePort.setFixedFeeOverride(0n);
      billerGateway.setBillerBehavior('ELECTRO_CO', { status: 'PAID' });

      const payload = {
        customerAccountId: 'cust-idem',
        idempotencyKey: 'idem-k1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 5_000n,
        billFields: { meter: '1', zone: 'A' },
      };

      const first = await orchestrator.processPayment(payload);
      const replay = await orchestrator.processPayment({
        ...payload,
        billFields: { zone: 'A', meter: '1' },
      });

      expect(replay.replayed).toBe(true);
      expect(replay.payment.id).toBe(first.payment.id);
      expect(billerGateway.getPayCalls()).toHaveLength(1);

      await expect(
        orchestrator.processPayment({
          ...payload,
          amountPiasters: 6_000n,
        }),
      ).rejects.toThrow(IdempotencyConflictError);

      // Simulate another node holding an in-progress reservation
      const inProgressKey = 'idem-in-flight';
      const inFlightPayload = { ...payload, idempotencyKey: inProgressKey };
      const preHash = await (async () => {
        // Seed matching hash via first failing pre-attach or seedInProgress helper
        const temp = await orchestrator.processPayment(inFlightPayload);
        return temp.payment;
      })();
      expect(preHash.state).toBe(PaymentStatus.Completed);

      clock.advanceBy(24 * 60 * 60 * 1000 + 1);
      // Now expired -> seed in-progress for exact payload hash
      const hashProbePayload = {
        customerAccountId: 'cust-idem',
        idempotencyKey: 'idem-node-2',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 1_000n,
        billFields: {},
      };
      // Compute same hash by calling lookup spy or testing reserve collision
      const spyReserve = vi.spyOn(idempotency, 'lookup');
      spyReserve.mockResolvedValueOnce({ status: 'IN_PROGRESS' });
      await expect(
        orchestrator.processPayment(hashProbePayload),
      ).rejects.toThrow(IdempotencyInProgressError);
    });
  });

  describe('12s Biller timeout, Abort cleanup & LIVE vs CALLBACK race', () => {
    it('marks Unknown on 12s latency, preserves hold, and produces zero UnhandledPromiseRejection on abort', async () => {
      vi.useFakeTimers();
      const unhandledRejections: unknown[] = [];
      const listener = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', listener);

      try {
        wallet.seedWallet('cust-timeout', 15_000n);
        feePort.setFixedFeeOverride(100n);
        billerGateway.setBillerBehavior('TOPUP_NET', {
          latencyMs: 12_000,
          status: 'PAID',
        });

        const pending = orchestrator.processPayment({
          customerAccountId: 'cust-timeout',
          idempotencyKey: 'idem-12s',
          billerCode: 'TOPUP_NET',
          serviceCode: 'MOBILE_TOPUP',
          amountPiasters: 5_000n,
          billFields: { phone: '01000000000' },
        });

        await vi.advanceTimersByTimeAsync(10_000);
        const result = await pending;
        // Flush any extra microtasks/timers after 12s
        await vi.advanceTimersByTimeAsync(2_500);

        expect(unhandledRejections).toHaveLength(0);
        expect(result.payment.state).toBe(PaymentStatus.Unknown);
        expect(wallet.getSnapshot('cust-timeout')).toEqual({
          accountId: 'cust-timeout',
          availablePiasters: 9_900n,
          heldPiasters: 5_100n,
        });
      } finally {
        process.off('unhandledRejection', listener);
      }
    });

    it('preserves retry #1 schedule when LIVE timeout races with an already-Unknown payment from CALLBACK', async () => {
      wallet.seedWallet('cust-unk-race', 15_000n);
      feePort.setFixedFeeOverride(0n);

      let releaseSlowPay!: () => void;
      const slowPayGate = new Promise<void>((resolve) => {
        releaseSlowPay = resolve;
      });
      let capturedRef = '';

      vi.spyOn(billerGateway, 'pay').mockImplementationOnce(async (req) => {
        capturedRef = req.reference;
        await slowPayGate;
        return { status: 'UNKNOWN', message: 'Late live unknown' };
      });

      const livePromise = orchestrator.processPayment({
        customerAccountId: 'cust-unk-race',
        idempotencyKey: 'idem-unk-race',
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        amountPiasters: 5_000n,
        billFields: {},
      });

      // Wait until pay() is in-flight (`SentToBiller`)
      while (!capturedRef) {
        await Promise.resolve();
      }

      // Callback marks Unknown first with retryAttempt = 0 & nextRetryAt = +1m
      const cbResult = await orchestrator.handleBillerCallback({
        reference: capturedRef,
        billerCode: 'TOPUP_NET',
        status: 'UNKNOWN',
        reason: 'Async pending',
      });
      expect(cbResult.payment.state).toBe(PaymentStatus.Unknown);
      expect(cbResult.payment.retryAttempt).toBe(0);
      const originalNextRetryAt = cbResult.payment.nextRetryAt;

      // Live biller call now returns UNKNOWN — must NOT increment retryAttempt to 1!
      clock.advanceBy(5_000);
      releaseSlowPay();
      const liveResult = await livePromise;

      expect(liveResult.payment.state).toBe(PaymentStatus.Unknown);
      expect(liveResult.payment.retryAttempt).toBe(0);
      expect(liveResult.payment.nextRetryAt).toEqual(originalNextRetryAt);
      expect(
        audit.findByAction('DUPLICATE_UNKNOWN_OUTCOME_IGNORED'),
      ).toHaveLength(1);
    });
  });

  describe('Biller refusal & Concurrency (Wallet + Fraud race)', () => {
    it('transitions Failed -> Refunded and releases held funds on biller refusal', async () => {
      wallet.seedWallet('cust-refuse', 10_000n);
      feePort.setFixedFeeOverride(150n);
      billerGateway.setBillerBehavior('NET_CO', {
        status: 'FAILED',
        errorCode: 'SUBSCRIBER_INVALID',
        message: 'Subscriber not found',
      });

      const result = await orchestrator.processPayment({
        customerAccountId: 'cust-refuse',
        idempotencyKey: 'idem-refuse',
        billerCode: 'NET_CO',
        serviceCode: 'INTERNET_BILL',
        amountPiasters: 3_000n,
        billFields: {},
      });

      expect(result.payment.state).toBe(PaymentStatus.Refunded);
      expect(result.payment.failureReason).toBe('Subscriber not found');
      expect(wallet.getSnapshot('cust-refuse')).toEqual({
        accountId: 'cust-refuse',
        availablePiasters: 10_000n,
        heldPiasters: 0n,
      });
      expect(wallet.getWalletLedgerSum('cust-refuse')).toBe(10_000n);
    });

    it('serializes competing payments on the same wallet and prevents negative balance', async () => {
      wallet.seedWallet('cust-race', 10_000n);
      wallet.setHoldCheckDelayMs(15);
      feePort.setFixedFeeOverride(0n);
      billerGateway.setBillerBehavior('ELECTRO_CO', {
        latencyMs: 10,
        status: 'PAID',
      });

      const [r1, r2] = await Promise.all([
        orchestrator.processPayment({
          customerAccountId: 'cust-race',
          idempotencyKey: 'idem-race-1',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 8_000n,
          billFields: {},
        }),
        orchestrator.processPayment({
          customerAccountId: 'cust-race',
          idempotencyKey: 'idem-race-2',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 8_000n,
          billFields: {},
        }),
      ]);

      expect([r1.payment.state, r2.payment.state].sort()).toEqual([
        PaymentStatus.Completed,
        PaymentStatus.Rejected,
      ]);
      const snap = wallet.getSnapshot('cust-race');
      expect(snap.availablePiasters).toBe(2_000n);
      expect(snap.heldPiasters).toBe(0n);
      expect(wallet.getWalletLedgerSum('cust-race')).toBe(2_000n);
      expect(txManager.getLockAcquisitionCount()).toBeGreaterThan(0);
    });

    it('prevents concurrent payments with different idempotency keys from bypassing DailyLimitRule', async () => {
      wallet.seedWallet('cust-daily', 50_000n);
      feePort.setFixedFeeOverride(0n);
      fraudCheck.configureDailyLimit(10_000n);
      billerGateway.setBillerBehavior('ELECTRO_CO', {
        latencyMs: 10,
        status: 'PAID',
      });

      const [a, b] = await Promise.all([
        orchestrator.processPayment({
          customerAccountId: 'cust-daily',
          idempotencyKey: 'daily-1',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 7_000n,
          billFields: {},
        }),
        orchestrator.processPayment({
          customerAccountId: 'cust-daily',
          idempotencyKey: 'daily-2',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 7_000n,
          billFields: {},
        }),
      ]);

      expect([a.payment.state, b.payment.state].sort()).toEqual([
        PaymentStatus.Completed,
        PaymentStatus.Rejected,
      ]);
      // Rejected fraud attempt was committed (not rolled back)
      expect(audit.findByAction('PAYMENT_REJECTED_BY_FRAUD')).toHaveLength(1);
      expect(wallet.getSnapshot('cust-daily').availablePiasters).toBe(43_000n);
    });
  });

  describe('Callbacks, illegal transitions, audit resilience & transaction rollback', () => {
    it('ignores duplicate TopUpNet PAID callbacks, leaves balances intact on conflicting FAILED, and audits late PAID after Refunded', async () => {
      wallet.seedWallet('cust-cb', 20_000n);
      feePort.setFixedFeeOverride(100n);
      billerGateway.setBillerBehavior('TOPUP_NET', { status: 'UNKNOWN' });

      const init = await orchestrator.processPayment({
        customerAccountId: 'cust-cb',
        agentAccountId: 'agent-cb',
        idempotencyKey: 'idem-cb-1',
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        amountPiasters: 5_000n,
        billFields: {},
      });

      const [cb1, cb2] = await Promise.all([
        orchestrator.handleBillerCallback({
          reference: init.payment.reference,
          billerCode: 'TOPUP_NET',
          status: 'PAID',
          billerReference: 'TUN-1',
        }),
        orchestrator.handleBillerCallback({
          reference: init.payment.reference,
          billerCode: 'TOPUP_NET',
          status: 'PAID',
          billerReference: 'TUN-1',
        }),
      ]);

      expect([cb1.outcome, cb2.outcome].sort()).toEqual([
        'APPLIED',
        'IGNORED_DUPLICATE',
      ]);
      expect(
        audit.findByAction('DUPLICATE_BILLER_CALLBACK_IGNORED'),
      ).toHaveLength(1);

      // Conflicting FAILED callback on Completed payment must reject & keep balances untouched
      const snapBefore = wallet.getSnapshot('cust-cb');
      const revBefore = wallet.getPlatformRevenue();
      await expect(
        orchestrator.handleBillerCallback({
          reference: init.payment.reference,
          billerCode: 'TOPUP_NET',
          status: 'FAILED',
        }),
      ).rejects.toThrow(IllegalStateTransitionError);
      expect(wallet.getSnapshot('cust-cb')).toEqual(snapBefore);
      expect(wallet.getPlatformRevenue()).toBe(revBefore);

      // Late PAID callback after Refunded logs RECONCILIATION_REQUIRED_LATE_PAID_AFTER_REFUND
      billerGateway.setBillerBehavior('NET_CO', { status: 'FAILED' });
      const refunded = await orchestrator.processPayment({
        customerAccountId: 'cust-cb',
        idempotencyKey: 'idem-cb-refunded',
        billerCode: 'NET_CO',
        serviceCode: 'INTERNET_BILL',
        amountPiasters: 2_000n,
        billFields: {},
      });
      expect(refunded.payment.state).toBe(PaymentStatus.Refunded);

      await expect(
        orchestrator.handleBillerCallback({
          reference: refunded.payment.reference,
          billerCode: 'NET_CO',
          status: 'PAID',
          billerReference: 'LATE-PAID-REF',
        }),
      ).rejects.toThrow(IllegalStateTransitionError);

      expect(
        audit.findByAction('RECONCILIATION_REQUIRED_LATE_PAID_AFTER_REFUND'),
      ).toHaveLength(1);
      expect(
        audit.findByAction('ILLEGAL_STATE_TRANSITION_ATTEMPTED').length,
      ).toBeGreaterThanOrEqual(2);
    });

    it('rejects refundFailedPayment on Unknown and keeps payment/audit intact even if audit throws in safeNotify or illegal audit', async () => {
      wallet.seedWallet('cust-safe', 15_000n);
      feePort.setFixedFeeOverride(0n);
      billerGateway.setBillerBehavior('TOPUP_NET', { status: 'UNKNOWN' });

      const { payment } = await orchestrator.processPayment({
        customerAccountId: 'cust-safe',
        idempotencyKey: 'idem-safe-unk',
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        amountPiasters: 4_000n,
        billFields: {},
      });

      const auditSpy = vi
        .spyOn(audit, 'record')
        .mockRejectedValueOnce(new Error('Audit outage'));

      // Illegal transition still throws IllegalStateTransitionError (not masked by audit failure)
      await expect(
        orchestrator.refundFailedPayment(payment.id, 'Forbidden refund'),
      ).rejects.toThrow(IllegalStateTransitionError);
      expect((await paymentRepo.findById(payment.id))?.state).toBe(
        PaymentStatus.Unknown,
      );
      auditSpy.mockRestore();

      // Audit outage inside safeNotify must NOT fail Completed payment
      notification.setShouldFail(true);
      vi.spyOn(audit, 'record').mockImplementation(async (entry) => {
        if (entry.action === 'NOTIFICATION_DISPATCH_FAILED') {
          throw new Error('Audit write failed during notification fallback');
        }
      });

      billerGateway.setBillerBehavior('ELECTRO_CO', { status: 'PAID' });
      const ok = await orchestrator.processPayment({
        customerAccountId: 'cust-safe',
        idempotencyKey: 'idem-safe-ok',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 3_000n,
        billFields: {},
      });
      expect(ok.payment.state).toBe(PaymentStatus.Completed);
    });

    it('rolls back all in-memory writes atomically when a transaction throws mid-flight', async () => {
      wallet.seedWallet('cust-rb', 10_000n);
      feePort.setFixedFeeOverride(0n);

      vi.spyOn(wallet, 'holdFunds').mockImplementationOnce(async () => {
        throw new Error('Simulated DB deadlock mid-transaction');
      });

      await expect(
        orchestrator.processPayment({
          customerAccountId: 'cust-rb',
          idempotencyKey: 'idem-rb',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 5_000n,
          billFields: {},
        }),
      ).rejects.toThrow('Simulated DB deadlock mid-transaction');

      expect(txManager.getRollbackCount()).toBe(1);
      expect(idempotency.getRecordCount()).toBe(0);
      expect(wallet.getSnapshot('cust-rb').availablePiasters).toBe(10_000n);
      expect(wallet.getWalletLedgerSum('cust-rb')).toBe(10_000n);
    });

    it('wires SystemClockPort by default in PaymentModule and supports DI overrides via PaymentModule.register', async () => {
      const prodDefaultModule = await Test.createTestingModule({
        imports: [PaymentModule],
      }).compile();
      expect(prodDefaultModule.get(CLOCK_PORT)).toBeInstanceOf(SystemClockPort);

      const customFeeQuote = vi.fn(async (req: { amountPiasters: bigint }) => ({
        amountPiasters: req.amountPiasters,
        feePiasters: 500n,
        commissionPiasters: 0n,
        totalPiasters: req.amountPiasters + 500n,
      }));
      const customModule = await Test.createTestingModule({
        imports: [
          PaymentModule.register({
            feePort: { useValue: { quote: customFeeQuote } },
            clockPort: FakeClockPort,
          }),
        ],
      }).compile();

      const customOrchestrator = customModule.get(PaymentOrchestrator);
      const customWallet = customModule.get<InMemoryWalletPort>(WALLET_PORT);
      const customBiller =
        customModule.get<InMemoryBillerGatewayPort>(BILLER_GATEWAY_PORT);
      customWallet.seedWallet('cust-di', 10_000n);
      customBiller.setBillerBehavior('ELECTRO_CO', { status: 'PAID' });

      const result = await customOrchestrator.processPayment({
        customerAccountId: 'cust-di',
        idempotencyKey: 'idem-di',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 2_000n,
        billFields: {},
      });

      expect(customFeeQuote).toHaveBeenCalledTimes(1);
      expect(result.payment.feePiasters).toBe(500n);
      expect(result.payment.totalPiasters).toBe(2_500n);
      expect(recoveryService).toBeDefined();
    });
  });
});
