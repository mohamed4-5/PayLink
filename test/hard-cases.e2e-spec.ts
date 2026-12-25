/**
 * One automated test per hard case in brief section 2.7, against PostgreSQL,
 * the real application wiring and the mock billers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service.js';
import { BillerGatewayService } from '../src/modules/biller-integration/biller-gateway.service.js';
import type { BillerAdapter } from '../src/modules/biller-integration/biller-adapter.js';
import { NotificationDispatcher } from '../src/modules/notifications/notification-dispatcher.service.js';
import { ReconciliationService } from '../src/modules/reconciliation/reconciliation.service.js';
import {
  adminToken,
  aqua,
  electro,
  newCustomer,
  SCALED_TIMEOUT_MS,
  startStack,
  topUpNet,
  type TestStack,
} from './support/stack.js';

let stack: TestStack;
let db: DatabaseService;

async function ledgerFor(reference: string) {
  const r = await db.query<{ entry_type: string; groups: string }>(
    `SELECT le.entry_type, COUNT(DISTINCT le.group_id)::text AS groups
     FROM ledger_entries le JOIN payments p ON p.id = le.payment_id
     WHERE p.reference = $1 GROUP BY le.entry_type`,
    [reference],
  );
  return Object.fromEntries(
    r.rows.map((x) => [x.entry_type, Number(x.groups)]),
  );
}

async function wallet(token: string) {
  const res = await stack
    .http()
    .get('/wallets/me')
    .set('authorization', `Bearer ${token}`)
    .expect(200);
  return {
    available: BigInt(res.body.available_piasters),
    held: BigInt(res.body.held_piasters),
  };
}

async function setNotificationRetryImmediate() {
  await db.query(
    `UPDATE system_configs SET config_value = '{"maxRetries": 3, "delaysMs": [0, 0, 0]}'::jsonb WHERE config_key = 'notification_retry'`,
  );
}

async function drainNotifications() {
  const dispatcher = stack.app.get(NotificationDispatcher);
  for (let i = 0; i < 6; i += 1) await dispatcher.runOnce();
}

beforeAll(async () => {
  stack = await startStack();
  db = stack.app.get(DatabaseService);
});

afterAll(async () => {
  await db.query(
    `UPDATE system_configs SET config_value = '{"maxRetries": 3, "delaysMs": [30000, 60000, 120000]}'::jsonb WHERE config_key = 'notification_retry'`,
  );
  await stack?.close();
});

describe('Hard cases (brief section 2.7)', () => {
  it('1. the same payment sent twice gives one payment and one charge', async () => {
    const c = await newCustomer(stack);
    const send = () =>
      stack
        .http()
        .post('/payments')
        .set('authorization', `Bearer ${c.token}`)
        .set('idempotency-key', 'hc1-key')
        .send(electro());
    const first = await send().expect(200);
    const second = await send().expect(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.payment.reference).toBe(first.body.payment.reference);
    expect(await ledgerFor(first.body.payment.reference)).toEqual({
      HOLD: 1,
      CHARGE: 1,
      FEE: 1,
    });
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM payments WHERE customer_account_id = $1`,
      [c.id],
    );
    expect(count.rows[0].n).toBe(1);
    expect((await wallet(c.token)).available).toBe(100_000n - 35_250n);
  });

  it('1b. twenty parallel duplicates still create exactly one payment', async () => {
    const c = await newCustomer(stack);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        stack
          .http()
          .post('/payments')
          .set('authorization', `Bearer ${c.token}`)
          .set('idempotency-key', 'hc1b-key')
          .send(electro()),
      ),
    );
    const references = new Set(
      results
        .filter((r) => r.status === 200)
        .map((r) => r.body.payment.reference),
    );
    expect(references.size).toBe(1);
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM payments WHERE customer_account_id = $1`,
      [c.id],
    );
    expect(count.rows[0].n).toBe(1);
    expect((await wallet(c.token)).available).toBe(100_000n - 35_250n);
  });

  it('2. a biller slower than the timeout leaves the payment Unknown with the money held', async () => {
    const c = await newCustomer(stack);
    // 12 s against a 10 s timeout, scaled to 1.5 s against 1 s.
    await stack.control('electroco', { latencyMs: SCALED_TIMEOUT_MS * 1.5 });
    try {
      const res = await stack
        .http()
        .post('/payments')
        .set('authorization', `Bearer ${c.token}`)
        .set('idempotency-key', 'hc2-key')
        .send(electro())
        .expect(202);
      expect(res.body.payment.state).toBe('UNKNOWN');
      expect(res.body.message).toMatch(/being processed/i);
      expect(res.body.payment.nextRetryAt).not.toBeNull();
      expect(await wallet(c.token)).toEqual({
        available: 100_000n - 35_250n,
        held: 35_250n,
      });
      expect(await ledgerFor(res.body.payment.reference)).toEqual({ HOLD: 1 });
    } finally {
      await stack.control('electroco', { latencyMs: 0 });
    }
  });

  it('3. AquaCo refuses with an error code: Failed, hold released, SMS with a clear reason', async () => {
    await setNotificationRetryImmediate();
    const c = await newCustomer(stack);
    await stack.control('aquaco', { mode: 'fail', failCode: '57' });
    try {
      const res = await stack
        .http()
        .post('/payments')
        .set('authorization', `Bearer ${c.token}`)
        .set('idempotency-key', 'hc3-key')
        .send(aqua())
        .expect(422);
      expect(res.body.payment.state).toBe('REFUNDED');
      expect(res.body.payment.failureReason).toBe('Water account is closed');
      const history = await stack
        .http()
        .get(`/payments/${res.body.payment.reference}`)
        .set('authorization', `Bearer ${c.token}`)
        .expect(200);
      expect(
        history.body.stateHistory.map((h: { toState: string }) => h.toState),
      ).toEqual([
        'INITIATED',
        'FUNDS_HELD',
        'SENT_TO_BILLER',
        'FAILED',
        'REFUNDED',
      ]);
      expect(await wallet(c.token)).toEqual({ available: 100_000n, held: 0n });
      await drainNotifications();
      const state = await stack.mockState();
      const sms = state.sent.sms.find((m: { text: string }) =>
        m.text.includes(res.body.payment.reference),
      );
      expect(sms?.text).toMatch(/failed: Water account is closed/);
    } finally {
      await stack.control('aquaco', { mode: 'ok' });
    }
  });

  it('4. two payments at the same moment that the balance covers once: one succeeds, never negative', async () => {
    const c = await newCustomer(stack, '40000'); // 400 EGP, each payment needs 352.50
    const results = await Promise.all(
      ['hc4-a', 'hc4-b'].map((key) =>
        stack
          .http()
          .post('/payments')
          .set('authorization', `Bearer ${c.token}`)
          .set('idempotency-key', key)
          .send(electro()),
      ),
    );
    const states = results
      .map((r) => r.body.payment.state)
      .sort((a: string, b: string) => a.localeCompare(b));
    expect(states).toEqual(['COMPLETED', 'REJECTED']);
    const rejected = results.find((r) => r.body.payment.state === 'REJECTED');
    expect(rejected?.body.payment.failureReason).toMatch(/INSUFFICIENT_FUNDS/);
    const w = await wallet(c.token);
    expect(w.available).toBe(40_000n - 35_250n);
    expect(w.available >= 0n && w.held >= 0n).toBe(true);
  });

  it('5. SMS provider down: the payment completes, the SMS is retried 3 times then marked undelivered', async () => {
    await setNotificationRetryImmediate();
    const c = await newCustomer(stack);
    await stack.control('sms', { mode: 'down' });
    try {
      const res = await stack
        .http()
        .post('/payments')
        .set('authorization', `Bearer ${c.token}`)
        .set('idempotency-key', 'hc5-key')
        .send(electro())
        .expect(200);
      expect(res.body.payment.state).toBe('COMPLETED');
      await drainNotifications();
      const n = await db.query<{
        channel: string;
        status: string;
        attempts: number;
      }>(
        `SELECT n.channel, n.status, n.attempts FROM notifications n JOIN payments p ON p.id = n.payment_id
         WHERE p.reference = $1 ORDER BY n.channel`,
        [res.body.payment.reference],
      );
      expect(n.rows).toEqual([
        { channel: 'PUSH', status: 'SENT', attempts: 1 },
        { channel: 'SMS', status: 'UNDELIVERED', attempts: 4 },
      ]);
    } finally {
      await stack.control('sms', { mode: 'ok' });
    }
  });

  it('6. TopUpNet calls back twice with success: completes once, the second callback is ignored and logged', async () => {
    const c = await newCustomer(stack);
    const res = await stack
      .http()
      .post('/payments')
      .set('authorization', `Bearer ${c.token}`)
      .set('idempotency-key', 'hc6-key')
      .send(topUpNet())
      .expect(202);
    const reference = res.body.payment.reference;
    expect(res.body.payment.state).toBe('UNKNOWN');
    const callback = () =>
      stack
        .http()
        .post('/payments/callbacks/TOPUP_NET')
        .set('x-callback-token', 'test-callback-token')
        .send({ ref: reference, status: 'success', topup_id: 'TN-1' })
        .expect(200);
    expect((await callback()).body.outcome).toBe('APPLIED');
    expect((await callback()).body.outcome).toBe('IGNORED_DUPLICATE');
    expect(await ledgerFor(reference)).toEqual({ HOLD: 1, CHARGE: 1, FEE: 1 });
    const audit = await db.query(
      `SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'DUPLICATE_BILLER_CALLBACK_IGNORED' AND target_id = $1`,
      [res.body.payment.id],
    );
    expect(audit.rows[0].n).toBe(1);
    // A callback without the shared token is refused.
    await stack
      .http()
      .post('/payments/callbacks/TOPUP_NET')
      .send({ ref: reference, status: 'failed' })
      .expect(401);
  });

  it('7. the settlement file lists a payment PayLink has as Failed: flagged for support', async () => {
    const c = await newCustomer(stack);
    await stack.control('aquaco', { mode: 'fail', failCode: '14' });
    let reference: string;
    try {
      const res = await stack
        .http()
        .post('/payments')
        .set('authorization', `Bearer ${c.token}`)
        .set('idempotency-key', 'hc7-key')
        .send(aqua())
        .expect(422);
      reference = res.body.payment.reference;
    } finally {
      await stack.control('aquaco', { mode: 'ok' });
    }
    const admin = await adminToken(stack);
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });
    const upload = await stack
      .http()
      .post('/reconciliation/settlement-files')
      .set('authorization', `Bearer ${admin}`)
      .send({
        billerCode: 'AQUA_CO',
        fileDate: today,
        csv: `payment_reference,biller_reference,amount_egp,status\n${reference},AQU-77,350.00,PAID\n`,
      })
      .expect(202);
    // The reconciliation worker consumes the event published by the upload.
    await stack.app.get(ReconciliationService).runOnce();
    const report = await stack
      .http()
      .get(
        `/reconciliation/settlement-files/${upload.body.settlementFileId}/report`,
      )
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    expect(report.body.file.status).toBe('PROCESSED');
    expect(report.body.differences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payment_reference: reference,
          diff_type: 'PAID_AT_BILLER_NOT_COMPLETED',
        }),
      ]),
    );
  });

  it('8. a new biller needs only a new adapter and configuration', async () => {
    // The new integration: a GasCo adapter registered with the gateway.
    const gasCo: BillerAdapter = {
      billerCode: 'GAS_CO',
      inquire: async () => ({ amountPiasters: 12_000n }),
      pay: async (p) => ({
        status: 'PAID',
        billerReference: `GAS-${p.reference.slice(-6)}`,
      }),
      queryStatus: async () => ({ status: 'PAID' }),
    };
    stack.app.get(BillerGatewayService).registerAdapter(gasCo);

    // The new configuration: catalog rows through the admin API.
    const admin = await adminToken(stack);
    const code = 'GAS_CO';
    const exists = await db.query(`SELECT 1 FROM billers WHERE code = $1`, [
      code,
    ]);
    if (!exists.rows.length) {
      await stack
        .http()
        .post('/admin/billers')
        .set('authorization', `Bearer ${admin}`)
        .send({
          code,
          name: 'GasCo',
          protocol: 'REST_JSON',
          category: 'WATER',
          services: [
            {
              code: 'GAS_BILL',
              category: 'WATER',
              minAmountPiasters: '500',
              maxAmountPiasters: '1000000',
              inputFields: {
                gasMeter: {
                  label: 'Gas meter',
                  required: true,
                  pattern: '^[0-9]{6}$',
                },
              },
            },
          ],
        })
        .expect(201);
    }

    const c = await newCustomer(stack);
    const res = await stack
      .http()
      .post('/payments')
      .set('authorization', `Bearer ${c.token}`)
      .set('idempotency-key', 'hc8-key')
      .send({
        billerCode: code,
        serviceCode: 'GAS_BILL',
        amountPiasters: '12000',
        billFields: { gasMeter: '123456' },
      })
      .expect(200);
    expect(res.body.payment.state).toBe('COMPLETED');
    expect(res.body.payment.feePiasters).toBe('250');
  });
});
