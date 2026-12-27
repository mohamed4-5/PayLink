import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElectroCoV2Adapter } from './electroco-v2.adapter.js';

const now = () => new Date('2026-12-15T10:00:00.000Z');

function mockFetch(status: number, body: unknown) {
  const fn = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe('ElectroCoV2Adapter (change request: new fields, piasters, signed requests)', () => {
  const adapter = new ElectroCoV2Adapter('http://electro', 'secret', now);

  it('sends piasters with the v2 field names and a valid HMAC signature', async () => {
    const fetchMock = mockFetch(200, {
      result: 'SUCCESS',
      transactionId: 'T-1',
    });
    const result = await adapter.pay({
      reference: 'PAY-1',
      serviceCode: 'ELEC_BILL',
      amountPiasters: 35_000n,
      billFields: { meterNumber: '12345678' },
    });
    expect(result).toEqual({ status: 'PAID', billerReference: 'T-1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://electro/v2/payments');
    const body = init.body as string;
    expect(JSON.parse(body)).toEqual({
      paymentRef: 'PAY-1',
      meterId: '12345678',
      amountPiasters: 35000,
    });
    const expected = createHmac('sha256', 'secret')
      .update(`2026-12-15T10:00:00.000Z.POST./v2/payments.${body}`)
      .digest('hex');
    expect(init.headers['x-electro-signature']).toBe(expected);
    expect(init.headers['x-electro-timestamp']).toBe(
      '2026-12-15T10:00:00.000Z',
    );
  });

  it('reads the bill amount in piasters', async () => {
    mockFetch(200, { meterId: '12345678', dueAmountPiasters: 35000 });
    await expect(
      adapter.inquire({
        serviceCode: 'ELEC_BILL',
        billFields: { meterNumber: '12345678' },
      }),
    ).resolves.toEqual({ amountPiasters: 35_000n });
  });

  it('maps DECLINED to FAILED with the reason code', async () => {
    mockFetch(200, { result: 'DECLINED', reasonCode: 'METER_CLOSED' });
    const result = await adapter.pay({
      reference: 'PAY-2',
      serviceCode: 'ELEC_BILL',
      amountPiasters: 100n,
      billFields: { meterNumber: '12345678' },
    });
    expect(result).toMatchObject({
      status: 'FAILED',
      errorCode: 'METER_CLOSED',
    });
  });

  it('treats a rejected signature or server error as a transport error (payment stays Unknown)', async () => {
    mockFetch(401, { error: 'bad signature' });
    await expect(
      adapter.queryStatus({ reference: 'PAY-3', serviceCode: 'ELEC_BILL' }),
    ).rejects.toThrow(/signature/);
    mockFetch(503, {});
    await expect(
      adapter.pay({
        reference: 'PAY-3',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 1n,
        billFields: { meterNumber: '1' },
      }),
    ).rejects.toThrow(/unavailable/);
  });

  it('reports an unknown reference as UNKNOWN', async () => {
    mockFetch(404, { result: 'UNKNOWN_REF' });
    await expect(
      adapter.queryStatus({ reference: 'X', serviceCode: 'ELEC_BILL' }),
    ).resolves.toMatchObject({
      status: 'UNKNOWN',
    });
  });

  it('refuses to start without a signing secret', () => {
    expect(() => new ElectroCoV2Adapter('http://electro', '')).toThrow();
  });
});
