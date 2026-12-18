import { describe, expect, it, vi } from 'vitest';
import { ConfigService } from '../src/shared/config.service.js';
import { FeeService } from '../src/modules/fees/fee.service.js';
import { BillerAdapterFactory } from '../src/modules/biller-integration/biller-adapter.factory.js';
import { BillerGatewayService } from '../src/modules/biller-integration/biller-gateway.service.js';
import type { BillerAdapter } from '../src/modules/biller-integration/biller-adapter.interface.js';
import {
  NotificationService,
  type NotificationProvider,
} from '../src/modules/notifications/notification.service.js';
import { ReconciliationService } from '../src/modules/reconciliation/reconciliation.service.js';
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
} from '../src/modules/payment-processing/fakes/in-memory-ports.js';
import { PaymentOrchestrator } from '../src/modules/payment-processing/payment-orchestrator.js';
import {
  PaymentStateMachine,
  PaymentStatus,
} from '../src/modules/payment-processing/payment-state-machine.js';

function createHarness(options?: {
  billerTimeoutMs?: number;
  notificationProvider?: NotificationProvider;
}) {
  const config = new ConfigService();
  const feeService = new FeeService(config);
  const clock = new FakeClockPort(new Date('2026-12-18T10:00:00Z'));
  const wallet = new InMemoryWalletPort();
  const billerGateway = new InMemoryBillerGatewayPort();
  const billerCatalog = new InMemoryBillerCatalogPort();
  const idempotency = new InMemoryIdempotencyPort();
  const audit = new InMemoryAuditPort();
  const fraudCheck = new InMemoryFraudCheckPort();
  const paymentRepo = new InMemoryPaymentRepositoryPort();
  const txManager = new InMemoryTransactionPort();
  const notifications = new NotificationService(
    config,
    undefined,
    options?.notificationProvider,
  );
  const stateMachine = new PaymentStateMachine();

  const orchestrator = new PaymentOrchestrator(
    stateMachine,
    wallet,
    billerGateway,
    billerCatalog,
    idempotency,
    audit,
    fraudCheck,
    feeService,
    paymentRepo,
    txManager,
    notifications,
    clock,
    { billerTimeoutMs: options?.billerTimeoutMs ?? 10_000 },
  );

  return {
    config,
    clock,
    wallet,
    billerGateway,
    billerCatalog,
    audit,
    paymentRepo,
    notifications,
    orchestrator,
  };
}

describe('The 8 Hard Cases (Section 5)', () => {
  it('test_hard_case_1_duplicate_payment', async () => {
    const h = createHarness();
    h.wallet.seedWallet('cust-1', 50000n);
    h.billerCatalog.setService({
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      isActive: true,
      requireExactAmount: false,
    });
    h.billerGateway.setBillerBehavior('ELECTROCO', {
      status: 'PAID',
      billerReference: 'ELEC-001',
    });

    const first = await h.orchestrator.processPayment({
      customerAccountId: 'cust-1',
      idempotencyKey: 'idem-hc-1',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      billFields: { meterNumber: '123456' },
    });
    const second = await h.orchestrator.processPayment({
      customerAccountId: 'cust-1',
      idempotencyKey: 'idem-hc-1',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      billFields: { meterNumber: '123456' },
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.payment.id).toBe(first.payment.id);
    expect(first.payment.state).toBe(PaymentStatus.Completed);
    // Charged once: 100 EGP + 2.50 EGP fixed fee = 10250 piasters
    const bal = await h.wallet.getBalance('cust-1');
    expect(bal.availablePiasters).toBe(50000n - 10250n);
    expect(bal.heldPiasters).toBe(0n);
  });

  it('test_hard_case_2_electroco_timeout_unknown_202_funds_held', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ billerTimeoutMs: 10_000 });
      h.wallet.seedWallet('cust-2', 50000n);
      h.billerCatalog.setService({
        billerCode: 'ELECTROCO',
        serviceCode: 'ELECTRICITY',
        isActive: true,
        requireExactAmount: false,
      });
      // ElectroCo takes 12s (> 10s configured timeout)
      h.billerGateway.setBillerBehavior('ELECTROCO', {
        latencyMs: 12_000,
        status: 'PAID',
        billerReference: 'LATE',
      });

      const promise = h.orchestrator.processPayment({
        customerAccountId: 'cust-2',
        idempotencyKey: 'idem-hc-2',
        billerCode: 'ELECTROCO',
        serviceCode: 'ELECTRICITY',
        amountPiasters: 10000n,
        billFields: { meterNumber: '123456' },
      });
      await vi.advanceTimersByTimeAsync(10_050);
      const res = await promise;

      expect(res.payment.state).toBe(PaymentStatus.Unknown);
      const bal = await h.wallet.getBalance('cust-2');
      // Funds stay HELD (never auto-refunded)
      expect(bal.availablePiasters).toBe(50000n - 10250n);
      expect(bal.heldPiasters).toBe(10250n);
    } finally {
      vi.useRealTimers();
    }
  });

  it('test_hard_case_3_aquaco_refuses_failed_refunded_sms', async () => {
    const h = createHarness();
    h.wallet.seedWallet('cust-3', 50000n);
    h.billerCatalog.setService({
      billerCode: 'AQUACO',
      serviceCode: 'WATER',
      isActive: true,
      requireExactAmount: true,
    });
    h.billerGateway.setBillerBehavior('AQUACO', {
      inquireAmountPiasters: 10000n,
      status: 'FAILED',
      errorCode: 'AQ_REFUSED_09',
      message: 'Account suspended at AquaCo',
    });

    const res = await h.orchestrator.processPayment({
      customerAccountId: 'cust-3',
      idempotencyKey: 'idem-hc-3',
      billerCode: 'AQUACO',
      serviceCode: 'WATER',
      amountPiasters: 10000n,
      billFields: { accountNumber: 'W-100' },
    });

    expect(res.payment.state).toBe(PaymentStatus.Refunded);
    const bal = await h.wallet.getBalance('cust-3');
    expect(bal.availablePiasters).toBe(50000n);
    expect(bal.heldPiasters).toBe(0n);

    const sms = h.notifications
      .getByPaymentId(res.payment.id)
      .find((n) => n.channel === 'SMS');
    expect(sms).toBeDefined();
    expect(sms?.type).toBe('FAILED');
    expect(sms?.message).toContain('Account suspended at AquaCo');
  });

  it('test_hard_case_4_simultaneous_payments_balance_covers_one', async () => {
    const h = createHarness();
    // Balance covers one electricity payment (10000 + 250 = 10250) but not two
    h.wallet.seedWallet('cust-4', 15000n);
    h.billerCatalog.setService({
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      isActive: true,
      requireExactAmount: false,
    });
    h.billerGateway.setBillerBehavior('ELECTROCO', {
      latencyMs: 20,
      status: 'PAID',
      billerReference: 'ELEC-CONC',
    });

    const [r1, r2] = await Promise.all([
      h.orchestrator.processPayment({
        customerAccountId: 'cust-4',
        idempotencyKey: 'idem-hc-4a',
        billerCode: 'ELECTROCO',
        serviceCode: 'ELECTRICITY',
        amountPiasters: 10000n,
        billFields: { meterNumber: '123456' },
      }),
      h.orchestrator.processPayment({
        customerAccountId: 'cust-4',
        idempotencyKey: 'idem-hc-4b',
        billerCode: 'ELECTROCO',
        serviceCode: 'ELECTRICITY',
        amountPiasters: 10000n,
        billFields: { meterNumber: '123456' },
      }),
    ]);

    const states = [r1.payment.state, r2.payment.state].sort();
    expect(states).toEqual([PaymentStatus.Completed, PaymentStatus.Rejected]);
    const bal = await h.wallet.getBalance('cust-4');
    expect(bal.availablePiasters).toBe(4750n);
    expect(bal.availablePiasters >= 0n).toBe(true);
    expect(bal.heldPiasters).toBe(0n);
  });

  it('test_hard_case_5_sms_provider_down_completed_retried_3x_undelivered', async () => {
    const failingProvider: NotificationProvider = {
      send: async () => {
        throw new Error('SMS provider 503 outage');
      },
    };
    const h = createHarness({ notificationProvider: failingProvider });
    h.wallet.seedWallet('cust-5', 50000n);
    h.billerCatalog.setService({
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      isActive: true,
      requireExactAmount: false,
    });
    h.billerGateway.setBillerBehavior('ELECTROCO', {
      status: 'PAID',
      billerReference: 'ELEC-SMS',
    });

    const res = await h.orchestrator.processPayment({
      customerAccountId: 'cust-5',
      idempotencyKey: 'idem-hc-5',
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      billFields: { meterNumber: '123456' },
    });

    // Payment MUST remain Completed despite notification failure
    expect(res.payment.state).toBe(PaymentStatus.Completed);

    // Retry pending notifications to reach 3 attempts -> UNDELIVERED
    await h.notifications.retryPending(new Date('2026-12-18T10:02:00Z'));
    await h.notifications.retryPending(new Date('2026-12-18T10:05:00Z'));

    const records = h.notifications.getByPaymentId(res.payment.id);
    expect(records.length).toBe(2); // SMS + PUSH
    for (const r of records) {
      expect(r.attempts).toBe(3);
      expect(r.status).toBe('UNDELIVERED');
    }
  });

  it('test_hard_case_6_topupnet_duplicate_callback_completes_once', async () => {
    const h = createHarness();
    h.wallet.seedWallet('cust-6', 50000n);
    h.billerCatalog.setService({
      billerCode: 'TOPUPNET',
      serviceCode: 'MOBILE_TOPUP',
      isActive: true,
      requireExactAmount: false,
    });
    h.billerGateway.setBillerBehavior('TOPUPNET', {
      status: 'UNKNOWN',
      billerReference: 'TOP-999',
      message: 'Accepted async',
    });

    const initial = await h.orchestrator.processPayment({
      customerAccountId: 'cust-6',
      idempotencyKey: 'idem-hc-6',
      billerCode: 'TOPUPNET',
      serviceCode: 'MOBILE_TOPUP',
      amountPiasters: 10000n,
      billFields: { phoneNumber: '01012345678' },
    });
    expect(initial.payment.state).toBe(PaymentStatus.Unknown);

    const cb1 = await h.orchestrator.handleBillerCallback({
      reference: initial.payment.reference,
      billerCode: 'TOPUPNET',
      status: 'PAID',
      billerReference: 'TOP-999',
    });
    const cb2 = await h.orchestrator.handleBillerCallback({
      reference: initial.payment.reference,
      billerCode: 'TOPUPNET',
      status: 'PAID',
      billerReference: 'TOP-999',
    });

    expect(cb1.outcome).toBe('APPLIED');
    expect(cb1.payment.state).toBe(PaymentStatus.Completed);
    expect(cb2.outcome).toBe('IGNORED_DUPLICATE');
    expect(cb2.payment.state).toBe(PaymentStatus.Completed);

    // Balance charged once: 100 EGP + 1.5% (1.50 EGP) = 10150 piasters
    const bal = await h.wallet.getBalance('cust-6');
    expect(bal.availablePiasters).toBe(50000n - 10150n);
    expect(bal.heldPiasters).toBe(0n);

    // Duplicate callback logged in audit
    expect(
      h.audit.getEntries().some((e) => e.action.includes('DUPLICATE')),
    ).toBe(true);
  });

  it('test_hard_case_7_settlement_file_failed_in_file', async () => {
    const recon = new ReconciliationService();
    const report = await recon.importAndReconcile(
      {
        billerCode: 'ELECTROCO',
        fileDate: '2026-12-18',
        rows: [
          {
            paymentReference: 'PAY-FAIL-IN-FILE',
            billerReference: 'ELEC-77',
            amountPiasters: '10000',
            statusInFile: 'PAID',
          },
        ],
      },
      [
        {
          id: 'pay-7',
          reference: 'PAY-FAIL-IN-FILE',
          billerCode: 'ELECTROCO',
          amountPiasters: 10000n,
          state: PaymentStatus.Failed,
        },
      ],
    );

    expect(report.differences).toHaveLength(1);
    expect(report.differences[0].diffType).toBe('FAILED_IN_FILE');
    expect(report.differences[0].paymentReference).toBe('PAY-FAIL-IN-FILE');
  });

  it('test_hard_case_8_add_new_biller_adapter_and_config_only', async () => {
    const config = new ConfigService();
    const factory = new BillerAdapterFactory(config);
    const gateway = new BillerGatewayService(factory);

    // Add config + new adapter ONLY; zero changes to existing modules
    const currentRegistry =
      await config.get<Record<string, unknown>>('billers_registry');
    await config.set('billers_registry', {
      ...currentRegistry,
      GASCO: { baseUrl: 'http://gasco:4004', timeoutMs: 10000 },
    });

    const gasAdapter: BillerAdapter = {
      billerCode: 'GASCO',
      inquire: async () => ({ amountPiasters: 7500n }),
      pay: async () => ({ status: 'PAID', billerReference: 'GAS-101' }),
      query: async () => ({ status: 'PAID', billerReference: 'GAS-101' }),
    };
    factory.register(gasAdapter);

    const inquiry = await gateway.inquire({
      billerCode: 'GASCO',
      serviceCode: 'GAS_BILL',
      billFields: { gasMeter: 'G-42' },
    });
    const pay = await gateway.pay({
      reference: 'PAY-GAS-1',
      billerCode: 'GASCO',
      serviceCode: 'GAS_BILL',
      amountPiasters: inquiry.amountPiasters,
      billFields: { gasMeter: 'G-42' },
    });

    expect(inquiry.amountPiasters).toBe(7500n);
    expect(pay.status).toBe('PAID');
    expect(pay.billerReference).toBe('GAS-101');
  });
});
