import { createHmac } from 'node:crypto';
import type { BillerResponse } from '../../payment-processing/ports.js';
import {
  BillerUnavailableError,
  httpJson,
  requireField,
  type AdapterInquiry,
  type AdapterPayment,
  type AdapterQuery,
  type BillerAdapter,
} from '../biller-adapter.js';

/**
 * ElectroCo API v2 (Phase 2 change request): new field names, amounts in
 * piasters (integers) and every request signed with HMAC-SHA256.
 *   GET  /v2/bills/:meterId                 -> { dueAmountPiasters: 35000 }
 *   POST /v2/payments { paymentRef, meterId, amountPiasters } -> { result: "SUCCESS"|"DECLINED", transactionId, reasonCode }
 *   GET  /v2/payments/:paymentRef           -> { result: "SUCCESS"|"DECLINED"|"UNKNOWN_REF" }
 * Signature: X-Electro-Signature = hex(HMAC_SHA256(secret, `${timestamp}.${METHOD}.${path}.${body}`)).
 */
export class ElectroCoV2Adapter implements BillerAdapter {
  readonly billerCode = 'ELECTRO_CO';

  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!secret) throw new Error('ElectroCo v2 needs ELECTROCO_V2_SECRET');
  }

  sign(method: string, path: string, body: string, timestamp: string): string {
    return createHmac('sha256', this.secret)
      .update(`${timestamp}.${method}.${path}.${body}`)
      .digest('hex');
  }

  async inquire(input: AdapterInquiry): Promise<{ amountPiasters: bigint }> {
    const meterId = requireField(input.billFields, 'meterNumber', 'meter');
    const res = await this.call(
      'GET',
      `/v2/bills/${encodeURIComponent(meterId)}`,
      undefined,
      input.signal,
    );
    if (res.status >= 500)
      throw new BillerUnavailableError(this.billerCode, `HTTP ${res.status}`);
    if (res.status !== 200)
      throw new Error(
        res.body?.message ?? `Bill not found for meter ${meterId}`,
      );
    const due = res.body?.dueAmountPiasters;
    if (!Number.isSafeInteger(due) || due < 0)
      throw new Error('ElectroCo v2 sent an invalid amount');
    return { amountPiasters: BigInt(due) };
  }

  async pay(input: AdapterPayment): Promise<BillerResponse> {
    const res = await this.call(
      'POST',
      '/v2/payments',
      {
        paymentRef: input.reference,
        meterId: requireField(input.billFields, 'meterNumber', 'meter'),
        amountPiasters: Number(input.amountPiasters),
      },
      input.signal,
    );
    return this.toResponse(res.status, res.body);
  }

  async queryStatus(input: AdapterQuery): Promise<BillerResponse> {
    const res = await this.call(
      'GET',
      `/v2/payments/${encodeURIComponent(input.reference)}`,
      undefined,
      input.signal,
    );
    if (res.status === 404 || res.body?.result === 'UNKNOWN_REF') {
      return {
        status: 'UNKNOWN',
        message: 'ElectroCo has no record of this payment yet',
      };
    }
    return this.toResponse(res.status, res.body);
  }

  private call(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ) {
    const timestamp = this.now().toISOString();
    const bodyText = body === undefined ? '' : JSON.stringify(body);
    return httpJson(`${this.baseUrl}${path}`, {
      method,
      body,
      signal,
      headers: {
        'x-electro-timestamp': timestamp,
        'x-electro-signature': this.sign(method, path, bodyText, timestamp),
      },
    });
  }

  private toResponse(status: number, body: any): BillerResponse {
    if (status >= 500)
      throw new BillerUnavailableError(this.billerCode, `HTTP ${status}`);
    if (status === 401)
      throw new BillerUnavailableError(this.billerCode, 'signature rejected');
    if (body?.result === 'SUCCESS')
      return { status: 'PAID', billerReference: body.transactionId };
    if (body?.result === 'DECLINED') {
      return {
        status: 'FAILED',
        errorCode: body.reasonCode,
        message: `ElectroCo declined the payment (${body.reasonCode ?? 'no code'})`,
      };
    }
    return {
      status: 'UNKNOWN',
      message: `Unexpected ElectroCo answer (HTTP ${status})`,
    };
  }
}
