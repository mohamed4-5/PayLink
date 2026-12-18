import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '../../../shared/config.service.js';
import { ElectroCoAdapter, signElectroCoV2 } from './electroco.adapter.js';

describe('ElectroCo API v2 Adapter (Change Request)', () => {
  const secret = 'test-electroco-v2-hmac-secret';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends integer piasters, v2 field names, and valid HMAC-SHA256 signature', async () => {
    const config = new ConfigService();
    await config.set('billers_registry', {
      ELECTROCO: {
        baseUrl: 'http://electroco:4001',
        timeoutMs: 10000,
        apiVersion: 'v2',
        signingSecret: secret,
      },
    });
    const adapter = new ElectroCoAdapter(config);

    let capturedBody = '';
    let capturedSig = '';
    let capturedTs = '';
    let capturedUrl = '';

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedSig = headers['x-electroco-signature'] ?? '';
      capturedTs = headers['x-electroco-timestamp'] ?? '';
      capturedBody = typeof init?.body === 'string' ? init.body : '';

      if (capturedUrl.endsWith('/v2/bills/query')) {
        return new Response(JSON.stringify({ meter_id: '123456', due_piasters: '15075' }), { status: 200 });
      }
      if (capturedUrl.endsWith('/v2/bills/pay')) {
        return new Response(
          JSON.stringify({ outcome: 'PAID', provider_tx_id: 'ELECV2-900', detail: 'Paid in piasters' }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ outcome: 'PAID', provider_tx_id: 'ELECV2-900' }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Inquire returns exact piasters (150.75 EGP = 15075n)
    const inq = await adapter.inquire({ meterNumber: '123456' });
    expect(inq.amountPiasters).toBe(15075n);
    expect(capturedUrl).toBe('http://electroco:4001/v2/bills/query');
    expect(JSON.parse(capturedBody)).toEqual({ meter_id: '123456' });
    expect(capturedSig).toBe(signElectroCoV2(secret, capturedTs, capturedBody));

    // 2. Pay sends v2 field names + integer piasters + valid HMAC signature
    const pay = await adapter.pay('REF-V2-1', 15075n, { meterNumber: '123456' });
    expect(pay.status).toBe('PAID');
    expect(pay.billerReference).toBe('ELECV2-900');
    expect(capturedUrl).toBe('http://electroco:4001/v2/bills/pay');
    expect(JSON.parse(capturedBody)).toEqual({
      clientTxId: 'REF-V2-1',
      meter_id: '123456',
      amount_piasters: '15075',
    });
    expect(capturedSig).toBe(signElectroCoV2(secret, capturedTs, capturedBody));

    // 3. Query signs empty body
    const q = await adapter.query('REF-V2-1');
    expect(q.status).toBe('PAID');
    expect(capturedSig).toBe(signElectroCoV2(secret, capturedTs, ''));
  });

  it('rejects requests when signingSecret is missing from config', async () => {
    const config = new ConfigService();
    await config.set('billers_registry', {
      ELECTROCO: { baseUrl: 'http://electroco:4001', timeoutMs: 10000, apiVersion: 'v2' },
    });
    const adapter = new ElectroCoAdapter(config);
    await expect(adapter.inquire({ meterNumber: '123456' })).rejects.toThrow(/signingSecret/);
  });

  it('rejects non-integer pound decimals in due_piasters and handles FAILED/UNKNOWN outcomes', async () => {
    const config = new ConfigService();
    const adapter = new ElectroCoAdapter(config);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith('/v2/bills/query')) {
          return new Response(
            JSON.stringify({ meter_id: '123456', due_piasters: '150.75' }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v2/bills/pay')) {
          return new Response(
            JSON.stringify({
              outcome: 'FAILED',
              code: 'METER_DISCONNECTED',
              detail: 'Meter is disconnected',
            }),
            { status: 422 },
          );
        }
        return new Response(JSON.stringify({ outcome: 'UNKNOWN' }), {
          status: 503,
        });
      }),
    );

    await expect(adapter.inquire({ meterNumber: '123456' })).rejects.toThrow(
      /invalid due_piasters/,
    );
    const failed = await adapter.pay('REF-V2-FAIL', 10000n, {
      meterNumber: '123456',
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.errorCode).toBe('METER_DISCONNECTED');

    const unknown = await adapter.query('REF-V2-UNK');
    expect(unknown.status).toBe('UNKNOWN');
  });
});
