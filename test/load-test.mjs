import { performance } from 'node:perf_hooks';
import { ConfigService } from '../dist/shared/config.service.js';
import { FeeService } from '../dist/modules/fees/fee.service.js';
import { ElectroCoAdapter } from '../dist/modules/biller-integration/adapters/electroco.adapter.js';
import { BillerAdapterFactory } from '../dist/modules/biller-integration/biller-adapter.factory.js';
import { BillerGatewayService } from '../dist/modules/biller-integration/biller-gateway.service.js';
import { NotificationService } from '../dist/modules/notifications/notification.service.js';
import { InProcessEventBus } from '../dist/modules/events/event-bus.js';
import {
  FakeClockPort,
  InMemoryAuditPort,
  InMemoryBillerCatalogPort,
  InMemoryFraudCheckPort,
  InMemoryIdempotencyPort,
  InMemoryPaymentRepositoryPort,
  InMemoryTransactionPort,
  InMemoryWalletPort,
} from '../dist/modules/payment-processing/fakes/in-memory-ports.js';
import { PaymentOrchestrator } from '../dist/modules/payment-processing/payment-orchestrator.js';
import { PaymentStateMachine } from '../dist/modules/payment-processing/payment-state-machine.js';

const args = process.argv.slice(2);
const targetUrl = args.find((a) => a.startsWith('--url='))?.slice(6);
const durationSec = Number(args.find((a) => a.startsWith('--duration='))?.slice(11) ?? 60);
const targetRps = Number(args.find((a) => a.startsWith('--rps='))?.slice(6) ?? 100);

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runInProcessLoadTest() {
  const config = new ConfigService();
  const bus = new InProcessEventBus();
  const feeService = new FeeService(config);
  const factory = new BillerAdapterFactory(config);
  const electroCo = new ElectroCoAdapter(config);
  factory.register(electroCo);
  const gateway = new BillerGatewayService(factory);
  const wallet = new InMemoryWalletPort();
  const catalog = new InMemoryBillerCatalogPort();
  const notifications = new NotificationService(
    config,
    undefined,
    { send: async () => {} },
    bus,
  );

  // Stub global fetch with realistic 1ms mock biller JSON/HMAC response (no socket bind required)
  globalThis.fetch = async (input) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.endsWith('/v2/bills/pay')) {
      return new Response(
        JSON.stringify({ outcome: 'PAID', provider_tx_id: `ELECV2-${Date.now()}` }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ due_piasters: '10000' }), { status: 200 });
  };

  catalog.setService({
    billerCode: 'ELECTROCO',
    serviceCode: 'ELECTRICITY',
    isActive: true,
    requireExactAmount: false,
  });

  const customerCount = 20;
  for (let c = 0; c < customerCount; c += 1) {
    wallet.seedWallet(`load-cust-${c}`, 1_000_000_000n);
  }

  const orchestrator = new PaymentOrchestrator(
    new PaymentStateMachine(),
    wallet,
    gateway,
    catalog,
    new InMemoryIdempotencyPort(),
    new InMemoryAuditPort(),
    new InMemoryFraudCheckPort(),
    feeService,
    new InMemoryPaymentRepositoryPort(),
    new InMemoryTransactionPort(),
    notifications,
    new FakeClockPort(new Date('2026-12-18T12:00:00Z')),
  );

  const latenciesMs = [];
  let completed = 0;
  let failed = 0;
  const startedAt = performance.now();

  for (let sec = 0; sec < durationSec; sec += 1) {
    const tickStart = performance.now();
    const batch = [];
    for (let i = 0; i < targetRps; i += 1) {
      const idx = sec * targetRps + i;
      const cust = `load-cust-${idx % customerCount}`;
      batch.push(
        (async () => {
          const t0 = performance.now();
          try {
            const res = await orchestrator.processPayment({
              customerAccountId: cust,
              idempotencyKey: `load-idem-${idx}`,
              billerCode: 'ELECTROCO',
              serviceCode: 'ELECTRICITY',
              amountPiasters: 10000n,
              billFields: { meterNumber: '123456' },
            });
            if (res.payment.state === 'COMPLETED') completed += 1;
            else failed += 1;
          } catch {
            failed += 1;
          } finally {
            latenciesMs.push(performance.now() - t0);
          }
        })(),
      );
    }
    await Promise.all(batch);
    const elapsed = performance.now() - tickStart;
    if (elapsed < 1000) {
      await new Promise((r) => setTimeout(r, 1000 - elapsed));
    }
  }

  const totalSec = (performance.now() - startedAt) / 1000;
  latenciesMs.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        mode: 'in-process-orchestrator-electroco-v2-hmac',
        durationSec: Number(totalSec.toFixed(2)),
        targetRps,
        totalRequests: completed + failed,
        completed,
        failed,
        achievedRps: Number(((completed + failed) / totalSec).toFixed(2)),
        p50Ms: Number(percentile(latenciesMs, 50).toFixed(2)),
        p95Ms: Number(percentile(latenciesMs, 95).toFixed(2)),
        p99Ms: Number(percentile(latenciesMs, 99).toFixed(2)),
      },
      null,
      2,
    ),
  );
}

async function runHttpLoadTest(baseUrl) {
  const phone = `+2010${String(Date.now()).slice(-8)}`;
  const regRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Load Tester', phone, password: 'LoadTestPassword2026!' }),
  });
  if (!regRes.ok) {
    throw new Error(`Register failed: HTTP ${regRes.status}`);
  }
  const { access_token: token } = await regRes.json();
  await fetch(`${baseUrl}/topups`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      source: 'CARD',
      amountPiasters: '50000000',
      cardNumber: '4111111111111111',
    }),
  });

  const latenciesMs = [];
  let ok = 0;
  let err = 0;
  const startedAt = performance.now();

  for (let sec = 0; sec < durationSec; sec += 1) {
    const tickStart = performance.now();
    const batch = [];
    for (let i = 0; i < targetRps; i += 1) {
      const idx = sec * targetRps + i;
      batch.push(
        (async () => {
          const t0 = performance.now();
          try {
            const res = await fetch(`${baseUrl}/payments`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
                'idempotency-key': `http-load-${idx}`,
              },
              body: JSON.stringify({
                billerCode: 'ELECTROCO',
                serviceCode: 'ELECTRICITY',
                amountPiasters: '10000',
                billFields: { meterNumber: '123456' },
              }),
            });
            if (res.ok) ok += 1;
            else err += 1;
          } catch {
            err += 1;
          } finally {
            latenciesMs.push(performance.now() - t0);
          }
        })(),
      );
    }
    await Promise.all(batch);
    const elapsed = performance.now() - tickStart;
    if (elapsed < 1000) {
      await new Promise((r) => setTimeout(r, 1000 - elapsed));
    }
  }

  const totalSec = (performance.now() - startedAt) / 1000;
  latenciesMs.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        mode: 'http-docker-stack',
        baseUrl,
        durationSec: Number(totalSec.toFixed(2)),
        targetRps,
        totalRequests: ok + err,
        ok,
        err,
        achievedRps: Number(((ok + err) / totalSec).toFixed(2)),
        p50Ms: Number(percentile(latenciesMs, 50).toFixed(2)),
        p95Ms: Number(percentile(latenciesMs, 95).toFixed(2)),
        p99Ms: Number(percentile(latenciesMs, 99).toFixed(2)),
      },
      null,
      2,
    ),
  );
}

if (targetUrl) {
  await runHttpLoadTest(targetUrl);
} else {
  await runInProcessLoadTest();
}
