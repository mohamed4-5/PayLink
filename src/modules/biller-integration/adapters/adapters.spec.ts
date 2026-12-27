import { afterEach, describe, expect, it, vi } from 'vitest';
import { AquaCoAdapter, xmlEscape, xmlValue } from './aquaco.adapter.js';
import { ElectroCoV1Adapter } from './electroco-v1.adapter.js';
import { NetCoBatchAdapter } from './netco.adapter.js';
import { TopUpNetAdapter } from './topupnet.adapter.js';

function stubFetch(status: number, body: string | object) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const fn = vi
    .fn()
    .mockImplementation(async () => new Response(text, { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

const pay = { reference: 'PAY-1', serviceCode: 'S', amountPiasters: 35_000n };

describe('ElectroCoV1Adapter (REST JSON, pounds)', () => {
  const a = new ElectroCoV1Adapter('http://e');
  it('converts the bill from pounds to piasters', async () => {
    stubFetch(200, { amount_due: '350.00' });
    await expect(
      a.inquire({ serviceCode: 'S', billFields: { meterNumber: '1' } }),
    ).resolves.toEqual({ amountPiasters: 35_000n });
  });
  it('sends pounds and maps PAID / FAILED', async () => {
    const f = stubFetch(200, { status: 'PAID', electro_ref: 'E1' });
    await expect(
      a.pay({ ...pay, billFields: { meterNumber: '1' } }),
    ).resolves.toEqual({ status: 'PAID', billerReference: 'E1' });
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({
      amount: '350.00',
      meter_number: '1',
    });
    stubFetch(422, { status: 'FAILED', error_code: 'E-9' });
    await expect(
      a.pay({ ...pay, billFields: { meterNumber: '1' } }),
    ).resolves.toMatchObject({ status: 'FAILED', errorCode: 'E-9' });
  });
  it('throws on server errors so the payment becomes Unknown', async () => {
    stubFetch(503, {});
    await expect(
      a.pay({ ...pay, billFields: { meterNumber: '1' } }),
    ).rejects.toThrow(/unavailable/);
    stubFetch(500, {});
    await expect(
      a.inquire({ serviceCode: 'S', billFields: { meterNumber: '1' } }),
    ).rejects.toThrow(/unavailable/);
  });
  it('maps an unknown reference to UNKNOWN and odd answers to UNKNOWN', async () => {
    stubFetch(404, { status: 'NOT_FOUND' });
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
    stubFetch(200, { status: 'WEIRD' });
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
  });
  it('requires the meter number', async () => {
    await expect(a.pay({ ...pay, billFields: {} })).rejects.toThrow(
      /Missing bill field/,
    );
  });
});

describe('AquaCoAdapter (SOAP XML)', () => {
  const a = new AquaCoAdapter('http://aq');
  const soap = (inner: string) =>
    `<s:Envelope><s:Body><aq:R>${inner}</aq:R></s:Body></s:Envelope>`;
  it('reads AmountDue from the XML', async () => {
    stubFetch(
      200,
      soap(
        '<aq:ResultCode>00</aq:ResultCode><aq:AmountDue>120.50</aq:AmountDue>',
      ),
    );
    await expect(
      a.inquire({ serviceCode: 'S', billFields: { accountNumber: '1' } }),
    ).resolves.toEqual({ amountPiasters: 12_050n });
  });
  it('escapes values in the envelope and maps result codes', async () => {
    const f = stubFetch(
      200,
      soap('<aq:ResultCode>00</aq:ResultCode><aq:AquaRef>A1</aq:AquaRef>'),
    );
    await expect(
      a.pay({ ...pay, billFields: { accountNumber: '1<2' } }),
    ).resolves.toEqual({ status: 'PAID', billerReference: 'A1' });
    expect(f.mock.calls[0][1].body).toContain(
      '<aq:AccountNo>1&lt;2</aq:AccountNo>',
    );
    expect(f.mock.calls[0][1].body).toContain('<aq:Amount>350.00</aq:Amount>');
    stubFetch(200, soap('<aq:ResultCode>51</aq:ResultCode>'));
    await expect(
      a.pay({ ...pay, billFields: { accountNumber: '1' } }),
    ).resolves.toMatchObject({
      status: 'FAILED',
      errorCode: 'AQUA-51',
      message: 'Amount is higher than the water bill',
    });
    stubFetch(200, soap('<aq:ResultCode>96</aq:ResultCode>'));
    await expect(
      a.pay({ ...pay, billFields: { accountNumber: '1' } }),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
  });
  it('handles an unknown reference, a failed inquiry and an HTTP outage', async () => {
    stubFetch(200, soap('<aq:ResultCode>25</aq:ResultCode>'));
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
    stubFetch(200, soap('<aq:ResultCode>14</aq:ResultCode>'));
    await expect(
      a.inquire({ serviceCode: 'S', billFields: { accountNumber: '1' } }),
    ).rejects.toThrow(/not found/);
    stubFetch(503, 'down');
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).rejects.toThrow(/unavailable/);
  });
  it('xml helpers', () => {
    expect(xmlEscape(`a&b"'<>`)).toBe('a&amp;b&quot;&apos;&lt;&gt;');
    expect(xmlValue('<x:T> 7 </x:T>', 'T')).toBe('7');
    expect(xmlValue('<a/>', 'T')).toBeNull();
  });
});

describe('TopUpNetAdapter (async REST)', () => {
  const a = new TopUpNetAdapter('http://t', 'http://paylink/cb');
  it('treats "accepted" as Unknown and passes the callback URL', async () => {
    const f = stubFetch(202, { status: 'ACCEPTED', topup_id: 'T1' });
    await expect(
      a.pay({ ...pay, billFields: { phoneNumber: '01012345678' } }),
    ).resolves.toMatchObject({
      status: 'UNKNOWN',
      billerReference: 'T1',
    });
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({
      callback_url: 'http://paylink/cb',
      amount_piasters: '35000',
    });
  });
  it('maps query results', async () => {
    stubFetch(200, { status: 'SUCCESS', topup_id: 'T1' });
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'PAID' });
    stubFetch(200, { status: 'FAILED', reason: 'no' });
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'FAILED', message: 'no' });
    stubFetch(200, { status: 'PENDING' });
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
    stubFetch(404, {});
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
    stubFetch(500, {});
    await expect(
      a.queryStatus({ reference: 'X', serviceCode: 'S' }),
    ).rejects.toThrow(/unavailable/);
  });
  it('translates its callback format', () => {
    expect(
      a.translateCallback({ ref: 'P1', status: 'success', topup_id: 'T1' }),
    ).toEqual({
      reference: 'P1',
      status: 'PAID',
      billerReference: 'T1',
    });
    expect(
      a.translateCallback({
        ref: 'P1',
        status: 'failed',
        reason: 'r',
        error_code: 'E',
      }),
    ).toMatchObject({
      status: 'FAILED',
      reason: 'r',
      errorCode: 'E',
    });
    expect(a.translateCallback({ reference: 'P1', status: '?' }).status).toBe(
      'UNKNOWN',
    );
    expect(() => a.translateCallback({})).toThrow();
  });
  it('has no live inquiry', async () => {
    await expect(a.inquire()).rejects.toThrow(/no live bill inquiry/);
  });
});

describe('NetCoBatchAdapter', () => {
  it('queues payments for the batch file and stays Unknown', async () => {
    const a = new NetCoBatchAdapter();
    await expect(a.pay({ ...pay, billFields: {} })).resolves.toMatchObject({
      status: 'UNKNOWN',
    });
    await expect(a.queryStatus()).resolves.toMatchObject({ status: 'UNKNOWN' });
    await expect(a.inquire()).rejects.toThrow();
  });
});
