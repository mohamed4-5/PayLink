import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryBillerCatalogPort,
  InMemoryBillerGatewayPort,
  InMemoryFeePort,
  InMemoryWalletPort,
} from '../src/modules/payment-processing/fakes/in-memory-ports.js';
import { PaymentStatus } from '../src/modules/payment-processing/payment-state-machine.js';
import { PaymentModule } from '../src/modules/payment-processing/payment.module.js';
import {
  BILLER_CATALOG_PORT,
  BILLER_GATEWAY_PORT,
  FEE_PORT,
  WALLET_PORT,
} from '../src/modules/payment-processing/ports.js';

describe('PaymentController & PaymentModule HTTP (e2e-offline)', () => {
  let app: INestApplication<App>;
  let wallet: InMemoryWalletPort;
  let billerGateway: InMemoryBillerGatewayPort;
  let billerCatalog: InMemoryBillerCatalogPort;
  let feePort: InMemoryFeePort;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PaymentModule.forTesting()],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    wallet = app.get(WALLET_PORT);
    billerGateway = app.get(BILLER_GATEWAY_PORT);
    billerCatalog = app.get(BILLER_CATALOG_PORT);
    feePort = app.get(FEE_PORT);
  });

  afterEach(async () => {
    await app.close();
  });

  it('POST /payments validates Idempotency-Key & string piasters, replays duplicates, and rejects conflicts', async () => {
    wallet.seedWallet('http-cust-1', 20_000n);
    feePort.setFixedFeeOverride(100n);
    billerGateway.setBillerBehavior('ELECTRO_CO', {
      status: 'PAID',
      billerReference: 'ELC-HTTP-1',
    });

    // Missing Idempotency-Key -> 400
    await request(app.getHttpServer())
      .post('/payments')
      .send({
        customerAccountId: 'http-cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: '5000',
        billFields: { meter: 'M-1' },
      })
      .expect(400);

    // Floating-point / numeric amountPiasters -> 400
    await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'http-idem-float')
      .send({
        customerAccountId: 'http-cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 50.25,
        billFields: {},
      })
      .expect(400);

    // Valid payment -> 200 OK
    const created = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'http-idem-1')
      .send({
        customerAccountId: 'http-cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: '5000',
        billFields: { meter: 'M-1' },
      })
      .expect(200);

    expect(created.body.replayed).toBe(false);
    expect(created.body.payment.state).toBe(PaymentStatus.Completed);
    expect(created.body.payment.amountPiasters).toBe('5000');
    expect(created.body.payment.feePiasters).toBe('100');
    expect(created.body.payment.totalPiasters).toBe('5100');

    // Duplicate Idempotency-Key with same payload -> 200 OK replay
    const replayed = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'http-idem-1')
      .send({
        customerAccountId: 'http-cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: '5000',
        billFields: { meter: 'M-1' },
      })
      .expect(200);

    expect(replayed.body.replayed).toBe(true);
    expect(replayed.body.payment.id).toBe(created.body.payment.id);

    // Same Idempotency-Key with different payload -> 409 Conflict
    await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'http-idem-1')
      .send({
        customerAccountId: 'http-cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: '6000',
        billFields: { meter: 'M-1' },
      })
      .expect(409);

    // GET /payments/:reference -> 200 with stateHistory
    const fetched = await request(app.getHttpServer())
      .get(`/payments/${created.body.payment.reference}`)
      .expect(200);
    expect(fetched.body.stateHistory).toHaveLength(4);

    // Missing reference -> 404
    await request(app.getHttpServer())
      .get('/payments/PAY-NON-EXISTENT')
      .expect(404);
  });

  it('handles 202 Unknown, duplicate TopUpNet callbacks (200), 409 conflicting callbacks, and 422 Rejected biller', async () => {
    wallet.seedWallet('http-cust-2', 20_000n);
    feePort.setFixedFeeOverride(0n);
    billerGateway.setBillerBehavior('TOPUP_NET', { status: 'UNKNOWN' });

    const accepted = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'http-idem-async')
      .send({
        customerAccountId: 'http-cust-2',
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        amountPiasters: '4000',
        billFields: { phone: '01000000000' },
      })
      .expect(202);

    const ref = accepted.body.payment.reference as string;

    const cb1 = await request(app.getHttpServer())
      .post('/payments/callbacks/TOPUP_NET')
      .send({
        reference: ref,
        status: 'PAID',
        billerReference: 'TUN-HTTP-1',
      })
      .expect(200);
    expect(cb1.body.outcome).toBe('APPLIED');
    expect(cb1.body.payment.state).toBe(PaymentStatus.Completed);

    const cb2 = await request(app.getHttpServer())
      .post('/payments/callbacks/TOPUP_NET')
      .send({
        reference: ref,
        status: 'PAID',
        billerReference: 'TUN-HTTP-1',
      })
      .expect(200);
    expect(cb2.body.outcome).toBe('IGNORED_DUPLICATE');

    // Conflicting FAILED callback on Completed -> 409 Conflict
    await request(app.getHttpServer())
      .post('/payments/callbacks/TOPUP_NET')
      .send({
        reference: ref,
        status: 'FAILED',
        reason: 'Conflicting callback',
      })
      .expect(409);

    // Disabled biller -> 422 Unprocessable Entity
    billerCatalog.setServiceActive('ELECTRO_CO', 'ELEC_BILL', false);
    const rejected = await request(app.getHttpServer())
      .post('/payments')
      .set('Idempotency-Key', 'http-idem-disabled')
      .send({
        customerAccountId: 'http-cust-2',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: '2000',
        billFields: {},
      })
      .expect(422);
    expect(rejected.body.payment.state).toBe(PaymentStatus.Rejected);
    expect(rejected.body.payment.failureReason).toBe('biller unavailable');
  });
});
