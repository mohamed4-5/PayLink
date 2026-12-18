import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '../../shared/config.service.js';
import { BillerAdapterFactory } from './biller-adapter.factory.js';
import { BillerGatewayService } from './biller-gateway.service.js';
import type { BillerAdapter } from './biller-adapter.interface.js';

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function bodyText(init?: RequestInit): string {
  return typeof init?.body === 'string' ? init.body : '';
}

describe('BillerIntegration (Adapter + Factory)', () => {
  let config: ConfigService;
  let factory: BillerAdapterFactory;
  let gateway: BillerGatewayService;

  beforeEach(async () => {
    config = new ConfigService();
    await config.set('billers_registry', {
      ELECTROCO: {
        baseUrl: 'http://electroco:4001',
        timeoutMs: 5000,
        apiVersion: 'v2',
        signingSecret: 'electroco-dev-hmac-secret-2026',
      },
      AQUACO: { baseUrl: 'http://aquaco:4002', timeoutMs: 5000 },
      TOPUPNET: { baseUrl: 'http://topupnet:4003', timeoutMs: 5000 },
    });
    factory = new BillerAdapterFactory(config);
    gateway = new BillerGatewayService(factory);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ElectroCo v2 adapter handles inquire, pay, and query in signed piasters', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = urlOf(input);
      if (url.endsWith('/v2/bills/query')) {
        return new Response(JSON.stringify({ due_piasters: '15000' }), { status: 200 });
      }
      if (url.endsWith('/v2/bills/pay')) {
        const body = JSON.parse(bodyText(init) || '{}') as { amount_piasters: string; clientTxId: string };
        expect(body.amount_piasters).toBe('15000');
        expect(body.clientTxId).toBe('R1');
        return new Response(JSON.stringify({ outcome: 'PAID', provider_tx_id: 'ELEC-123' }), { status: 200 });
      }
      return new Response(JSON.stringify({ outcome: 'PAID', provider_tx_id: 'ELEC-123' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const inq = await gateway.inquire({ billerCode: 'ELECTROCO', serviceCode: 'ELECTRICITY', billFields: { meterNumber: '123456' } });
    expect(inq.amountPiasters).toBe(15000n);
    const pay = await gateway.pay({ reference: 'R1', billerCode: 'ELECTROCO', serviceCode: 'ELECTRICITY', amountPiasters: 15000n, billFields: { meterNumber: '123456' } });
    expect(pay.status).toBe('PAID');
    expect(pay.billerReference).toBe('ELEC-123');
    const q = await gateway.queryStatus({ reference: 'R1', billerCode: 'ELECTROCO', serviceCode: 'ELECTRICITY' });
    expect(q.status).toBe('PAID');
  });

  it('AquaCo SOAP XML adapter handles inquiry, refusal error codes, and success', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const xml = bodyText(init);
      if (xml.includes('<WaterInquiry>')) {
        return new Response('<soap:Envelope><soap:Body><WaterInquiryResponse><duePiasters>20000</duePiasters></WaterInquiryResponse></soap:Body></soap:Envelope>', { status: 200 });
      }
      if (xml.includes('REFUSE-1')) {
        return new Response('<soap:Envelope><soap:Body><WaterPaymentResponse><resultCode>DECLINED</resultCode><errCode>AQ_EXACT_AMOUNT_EXCEEDED</errCode><desc>Amount exceeds bill</desc></WaterPaymentResponse></soap:Body></soap:Envelope>', { status: 422 });
      }
      if (xml.includes('<WaterStatus>')) {
        return new Response('<soap:Envelope><soap:Body><WaterStatusResponse><state>PAID</state><receiptNo>AQ-99</receiptNo></WaterStatusResponse></soap:Body></soap:Envelope>', { status: 200 });
      }
      return new Response('<soap:Envelope><soap:Body><WaterPaymentResponse><resultCode>OK</resultCode><receiptNo>AQ-99</receiptNo></WaterPaymentResponse></soap:Body></soap:Envelope>', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const inq = await gateway.inquire({ billerCode: 'AQUACO', serviceCode: 'WATER', billFields: { accountNumber: 'W-100' } });
    expect(inq.amountPiasters).toBe(20000n);
    const refused = await gateway.pay({ reference: 'REFUSE-1', billerCode: 'AQUACO', serviceCode: 'WATER', amountPiasters: 25000n, billFields: { accountNumber: 'W-100' } });
    expect(refused.status).toBe('FAILED');
    expect(refused.errorCode).toBe('AQ_EXACT_AMOUNT_EXCEEDED');
    const ok = await gateway.pay({ reference: 'OK-1', billerCode: 'AQUACO', serviceCode: 'WATER', amountPiasters: 20000n, billFields: { accountNumber: 'W-100' } });
    expect(ok.status).toBe('PAID');
    const q = await gateway.queryStatus({ reference: 'OK-1', billerCode: 'AQUACO', serviceCode: 'WATER' });
    expect(q.status).toBe('PAID');
  });

  it('TopUpNet async adapter returns UNKNOWN on accepted', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url.endsWith('/v1/topup/quote')) {
        return new Response(JSON.stringify({ amountPiasters: '5000' }), { status: 200 });
      }
      if (url.endsWith('/v1/topup')) {
        return new Response(JSON.stringify({ status: 'ACCEPTED', billerReference: 'TOP-1' }), { status: 202 });
      }
      return new Response(JSON.stringify({ status: 'PAID', billerReference: 'TOP-1' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const quote = await gateway.inquire({ billerCode: 'TOPUPNET', serviceCode: 'MOBILE_TOPUP', billFields: { phoneNumber: '01012345678' } });
    expect(quote.amountPiasters).toBe(5000n);
    const accepted = await gateway.pay({ reference: 'T1', billerCode: 'TOPUPNET', serviceCode: 'MOBILE_TOPUP', amountPiasters: 5000n, billFields: { phoneNumber: '01012345678' } });
    expect(accepted.status).toBe('UNKNOWN');
    const q = await gateway.queryStatus({ reference: 'T1', billerCode: 'TOPUPNET', serviceCode: 'MOBILE_TOPUP' });
    expect(q.status).toBe('PAID');
  });

  it('supports adding a new biller via factory registration only', async () => {
    const dummy: BillerAdapter = {
      billerCode: 'DUMMYCO',
      inquire: async () => ({ amountPiasters: 1000n }),
      pay: async () => ({ status: 'PAID', billerReference: 'DUM-1' }),
      query: async () => ({ status: 'PAID', billerReference: 'DUM-1' }),
    };
    factory.register(dummy);
    expect(factory.listRegisteredCodes()).toContain('DUMMYCO');
    const res = await gateway.pay({ reference: 'D1', billerCode: 'DUMMYCO', serviceCode: 'SVC', amountPiasters: 1000n, billFields: {} });
    expect(res.billerReference).toBe('DUM-1');
    expect(() => factory.forBiller('NONEXISTENT')).toThrow();
  });
});
