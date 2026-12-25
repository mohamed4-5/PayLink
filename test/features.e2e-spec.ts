/** Integration tests for the other functional and non-functional requirements. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service.js';
import { PaymentRecoveryService } from '../src/modules/payment-processing/payment-recovery.service.js';
import { ReconciliationService } from '../src/modules/reconciliation/reconciliation.service.js';
import {
  adminToken,
  aqua,
  electro,
  newCustomer,
  SCALED_TIMEOUT_MS,
  startStack,
  topUpNet,
  uniquePhone,
  type TestStack,
} from './support/stack.js';

let stack: TestStack;
let db: DatabaseService;
let admin: string;

const pay = (token: string, key: string, body: object) =>
  stack
    .http()
    .post('/payments')
    .set('authorization', `Bearer ${token}`)
    .set('idempotency-key', key)
    .send(body);

beforeAll(async () => {
  stack = await startStack();
  db = stack.app.get(DatabaseService);
  admin = await adminToken(stack);
});

afterAll(async () => {
  await stack?.close();
});

describe('Security and roles (NFR9)', () => {
  it('rejects anonymous payments and customers on admin endpoints', async () => {
    await stack.http().post('/payments').send(electro()).expect(401);
    const c = await newCustomer(stack, '0');
    await stack
      .http()
      .get('/admin/billers')
      .set('authorization', `Bearer ${c.token}`)
      .expect(403);
    await stack
      .http()
      .get('/support/payments/X')
      .set('authorization', `Bearer ${c.token}`)
      .expect(403);
  });

  it('takes the customer from the token, never from the body', async () => {
    const victim = await newCustomer(stack);
    const attacker = await newCustomer(stack, '0');
    const res = await pay(attacker.token, 'steal', {
      ...electro(),
      customerAccountId: victim.id,
    });
    expect(res.body.payment.customerAccountId).toBe(attacker.id);
    expect(res.body.payment.state).toBe('REJECTED');
  });

  it("does not show another customer's payment", async () => {
    const a = await newCustomer(stack);
    const b = await newCustomer(stack, '0');
    const res = await pay(a.token, 'private', electro()).expect(200);
    await stack
      .http()
      .get(`/payments/${res.body.payment.reference}`)
      .set('authorization', `Bearer ${b.token}`)
      .expect(404);
  });
});

describe('Resilience (NFR3): one biller down does not stop the others', () => {
  it('ElectroCo down -> Unknown, AquaCo and TopUpNet still work', async () => {
    const c = await newCustomer(stack, '200000');
    await stack.control('electroco', { mode: 'down' });
    try {
      const e = await pay(c.token, 'res-e', electro()).expect(202);
      expect(e.body.payment.state).toBe('UNKNOWN');
      const a = await pay(c.token, 'res-a', aqua()).expect(200);
      expect(a.body.payment.state).toBe('COMPLETED');
      const t = await pay(c.token, 'res-t', topUpNet()).expect(202);
      expect(t.body.payment.state).toBe('UNKNOWN');
    } finally {
      await stack.control('electroco', { mode: 'ok' });
    }
  });
});

describe('Fraud checks and limits (FR-18, FR-19, FR-21)', () => {
  it('rejects amounts out of range and above the daily limit with a clear reason', async () => {
    const c = await newCustomer(stack, '1000000');
    const small = await pay(c.token, 'lim-small', electro('499')).expect(422);
    expect(small.body.payment.failureReason).toMatch(/below the minimum/);
    // basic daily limit 5,000 EGP: 4,000 then 1,500 is over
    await pay(c.token, 'lim-1', electro('400000')).expect(200);
    const over = await pay(c.token, 'lim-2', electro('150000')).expect(422);
    expect(over.body.payment.failureReason).toMatch(
      /daily limit of 5000.00 EGP/,
    );
  });

  it('verified customers get the higher limit (FR-2)', async () => {
    const c = await newCustomer(stack, '1000000');
    await stack
      .http()
      .post(`/admin/accounts/${c.id}/verify`)
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    await pay(c.token, 'ver-1', electro('600000')).expect(200);
  });

  it('blocks the account for 10 minutes on the 6th payment within 60 seconds', async () => {
    const c = await newCustomer(stack, '1000000');
    for (let i = 0; i < 5; i += 1)
      await pay(c.token, `vel-${i}`, electro('1000')).expect(200);
    const sixth = await pay(c.token, 'vel-5', electro('1000')).expect(422);
    expect(sixth.body.payment.failureReason).toMatch(/blocked for 10 minutes/);
    const seventh = await pay(c.token, 'vel-6', electro('1000')).expect(422);
    expect(seventh.body.payment.failureReason).toMatch(/temporarily blocked/);
  });

  it('support can block and unblock an account, both audited', async () => {
    const c = await newCustomer(stack);
    await stack
      .http()
      .post(`/support/accounts/${c.id}/block`)
      .set('authorization', `Bearer ${admin}`)
      .send({ reason: 'fraud report' })
      .expect(200);
    const blocked = await pay(c.token, 'blk-1', electro()).expect(422);
    expect(blocked.body.payment.failureReason).toBe('Account is blocked');
    await stack
      .http()
      .post(`/support/accounts/${c.id}/unblock`)
      .set('authorization', `Bearer ${admin}`)
      .send({})
      .expect(200);
    await pay(c.token, 'blk-2', electro()).expect(200);
    const audit = await db.query(
      `SELECT action FROM audit_logs WHERE target_id = $1 AND action LIKE 'ACCOUNT_%BLOCKED' ORDER BY created_at`,
      [c.id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'ACCOUNT_BLOCKED',
      'ACCOUNT_UNBLOCKED',
    ]);
  });
});

describe('Fees, promotion and configuration without redeploy (FR-16, FR-24)', () => {
  it('a promotion set by the admin applies to the next payment and is audited', async () => {
    const before = await stack
      .http()
      .get('/admin/config')
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    const feeRules = before.body.find(
      (c: { key: string }) => c.key === 'fee_rules',
    ).value;
    try {
      await stack
        .http()
        .put('/admin/config/fee_rules')
        .set('authorization', `Bearer ${admin}`)
        .send({
          ...feeRules,
          promotion: {
            billerCode: 'ELECTRO_CO',
            startsAt: '2020-01-01T00:00:00Z',
            endsAt: '2099-01-01T00:00:00Z',
          },
        })
        .expect(200);
      const c = await newCustomer(stack);
      const res = await pay(c.token, 'promo', electro()).expect(200);
      expect(res.body.payment.feePiasters).toBe('0');
      await stack
        .http()
        .put('/admin/config/fee_rules')
        .set('authorization', `Bearer ${admin}`)
        .send({
          ...feeRules,
          byCategory: {
            WATER: { type: 'PERCENTAGE', rateBps: -5, minFeePiasters: '0' },
          },
        })
        .expect(400);
    } finally {
      await stack
        .http()
        .put('/admin/config/fee_rules')
        .set('authorization', `Bearer ${admin}`)
        .send(feeRules)
        .expect(200);
    }
    const audit = await db.query(
      `SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'CONFIG_UPDATED'`,
    );
    expect(audit.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it('bill inquiry shows amount, fee and total (FR-8)', async () => {
    const c = await newCustomer(stack, '0');
    const res = await stack
      .http()
      .post('/bills/inquiry')
      .set('authorization', `Bearer ${c.token}`)
      .send({
        billerCode: 'AQUA_CO',
        serviceCode: 'WATER_BILL',
        billFields: { accountNumber: '99887766' },
      })
      .expect(200);
    expect(res.body).toMatchObject({
      amountEgp: '350.00',
      feeEgp: '2.50',
      totalEgp: '352.50',
    });
  });

  it('AquaCo exact-amount services reject a different amount before holding money', async () => {
    const c = await newCustomer(stack);
    const res = await pay(c.token, 'exact', aqua('30000')).expect(422);
    expect(res.body.payment.failureReason).toBe('amount must equal bill');
    const ledger = await db.query(
      `SELECT COUNT(*)::int AS n FROM ledger_entries WHERE payment_id = $1`,
      [res.body.payment.id],
    );
    expect(ledger.rows[0].n).toBe(0);
  });
});

describe('Agents (FR-17) and refunds of completed payments (FR-27)', () => {
  it('an agent pays for a customer and earns 40% of the fee; a refund reverses it', async () => {
    const agentPhone = uniquePhone();
    const agent = await stack
      .http()
      .post('/admin/accounts')
      .set('authorization', `Bearer ${admin}`)
      .send({
        name: 'Corner Shop',
        phone: agentPhone,
        password: 'Agent-Pass-2026',
        role: 'AGENT',
      })
      .expect(201);
    const agentLogin = await stack
      .http()
      .post('/auth/login')
      .send({ phone: agentPhone, password: 'Agent-Pass-2026' })
      .expect(201);
    const c = await newCustomer(stack);
    const res = await pay(agentLogin.body.access_token, 'agent-1', {
      ...electro(),
      customerAccountId: c.id,
    }).expect(200);
    expect(res.body.payment).toMatchObject({
      state: 'COMPLETED',
      agentAccountId: agent.body.id,
      commissionPiasters: '100',
    });
    const agentWallet = await stack
      .http()
      .get('/wallets/me')
      .set('authorization', `Bearer ${agentLogin.body.access_token}`)
      .expect(200);
    expect(agentWallet.body.available_piasters).toBe('100');

    const refund = await stack
      .http()
      .post(`/payments/${res.body.payment.reference}/refund-requests`)
      .set('authorization', `Bearer ${c.token}`)
      .send({ reason: 'paid the wrong meter' })
      .expect(201);
    await stack
      .http()
      .post(`/support/refund-requests/${refund.body.id}/approve`)
      .set('authorization', `Bearer ${admin}`)
      .send({})
      .expect(200);
    const w = await stack
      .http()
      .get('/wallets/me')
      .set('authorization', `Bearer ${c.token}`)
      .expect(200);
    expect(w.body.available_piasters).toBe('100000');
    const after = await stack
      .http()
      .get('/wallets/me')
      .set('authorization', `Bearer ${agentLogin.body.access_token}`)
      .expect(200);
    expect(after.body.available_piasters).toBe('0');
    const p = await stack
      .http()
      .get(`/payments/${res.body.payment.reference}`)
      .set('authorization', `Bearer ${c.token}`)
      .expect(200);
    expect(p.body.state).toBe('COMPLETED');
  });
});

describe('Unknown payments: retries and reconciliation (FR-13, FR-26)', () => {
  it('a re-query after the timeout completes an Unknown payment', async () => {
    const c = await newCustomer(stack);
    await stack.control('electroco', { latencyMs: SCALED_TIMEOUT_MS * 1.5 });
    const res = await pay(c.token, 'retry-1', electro()).expect(202);
    await stack.control('electroco', { latencyMs: 0 });
    await new Promise((r) => setTimeout(r, SCALED_TIMEOUT_MS)); // mock finishes the slow request
    await db.query(
      `UPDATE payments SET next_retry_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
      [res.body.payment.id],
    );
    await stack.app.get(PaymentRecoveryService).recoverStuckPayments();
    const p = await stack
      .http()
      .get(`/payments/${res.body.payment.reference}`)
      .set('authorization', `Bearer ${c.token}`)
      .expect(200);
    expect(p.body.state).toBe('COMPLETED');
  });

  it('reconciliation completes a confirmed Unknown payment and fails one the biller never received', async () => {
    const c = await newCustomer(stack, '200000');
    await stack.control('electroco', { mode: 'down' });
    const confirmed = await pay(c.token, 'rec-1', electro()).expect(202);
    const missing = await pay(c.token, 'rec-2', electro()).expect(202);
    await stack.control('electroco', { mode: 'ok' });
    // retries exhausted for the second one
    await db.query(
      `UPDATE payments SET retry_attempt = 3, next_retry_at = NULL WHERE id = $1`,
      [missing.body.payment.id],
    );
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });
    const upload = await stack
      .http()
      .post('/reconciliation/settlement-files')
      .set('authorization', `Bearer ${admin}`)
      .send({
        billerCode: 'ELECTRO_CO',
        fileDate: today,
        csv: `payment_reference,biller_reference,amount_egp,status\n${confirmed.body.payment.reference},ELE-1,350.00,PAID\n`,
      })
      .expect(202);
    await stack
      .http()
      .post(
        `/reconciliation/settlement-files/${upload.body.settlementFileId}/run`,
      )
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    const get = (ref: string) =>
      stack
        .http()
        .get(`/payments/${ref}`)
        .set('authorization', `Bearer ${c.token}`);
    expect((await get(confirmed.body.payment.reference)).body.state).toBe(
      'COMPLETED',
    );
    expect((await get(missing.body.payment.reference)).body.state).toBe(
      'REFUNDED',
    );
    const w = await stack
      .http()
      .get('/wallets/me')
      .set('authorization', `Bearer ${c.token}`)
      .expect(200);
    expect(w.body.held_piasters).toBe('0');
    // the worker has nothing left to do for this file
    await stack.app.get(ReconciliationService).runOnce();
  });
});

describe('Auditability (NFR5) and reporting (FR-25, FR-28)', () => {
  it('every payment money movement has an audit record', async () => {
    const result = await db.query<{ n: number }>(
      `SELECT COUNT(DISTINCT le.payment_id)::int AS n FROM ledger_entries le
       WHERE le.payment_id IS NOT NULL AND le.refund_request_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.target_id = le.payment_id::text)`,
    );
    expect(result.rows[0].n).toBe(0);
  });

  it('audit records cannot be changed', async () => {
    await expect(
      db.query(
        `UPDATE audit_logs SET reason = 'x' WHERE id = (SELECT id FROM audit_logs LIMIT 1)`,
      ),
    ).rejects.toThrow(/append-only/);
  });

  it('admin sees daily totals per biller', async () => {
    const res = await stack
      .http()
      .get('/admin/reports/daily-totals')
      .set('authorization', `Bearer ${admin}`)
      .expect(200);
    const electroRow = res.body.billers.find(
      (b: { biller_code: string }) => b.biller_code === 'ELECTRO_CO',
    );
    expect(electroRow.completed_payments).toBeGreaterThan(0);
  });

  it('catalog: public list hides disabled billers; paying them is refused', async () => {
    await stack
      .http()
      .patch('/admin/billers/NET_CO')
      .set('authorization', `Bearer ${admin}`)
      .send({ active: false })
      .expect(200);
    try {
      const list = await stack.http().get('/billers').expect(200);
      expect(list.body.map((b: { code: string }) => b.code)).not.toContain(
        'NET_CO',
      );
      const c = await newCustomer(stack);
      await pay(c.token, 'netco-off', {
        billerCode: 'NET_CO',
        serviceCode: 'INTERNET_BILL',
        amountPiasters: '15000',
        billFields: { subscriberId: 'SUB-1234' },
      }).expect(400);
    } finally {
      await stack
        .http()
        .patch('/admin/billers/NET_CO')
        .set('authorization', `Bearer ${admin}`)
        .send({ active: true })
        .expect(200);
    }
  });
});
