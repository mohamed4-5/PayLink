import type { BillerResponse } from '../../payment-processing/ports.js';
import {
  BillerUnavailableError,
  InquiryNotSupportedError,
  httpJson,
  requireField,
  type AdapterPayment,
  type AdapterQuery,
  type BillerAdapter,
  type TranslatedCallback,
} from '../biller-adapter.js';

/**
 * TopUpNet: asynchronous REST. A top-up is first "accepted" (the payment goes
 * to Unknown with the money still held), and TopUpNet calls our callback URL
 * minutes later with "success" or "failed".
 */
export class TopUpNetAdapter implements BillerAdapter {
  readonly billerCode = 'TOPUP_NET';

  constructor(
    private readonly baseUrl: string,
    private readonly callbackUrl: string,
  ) {}

  inquire(): Promise<{ amountPiasters: bigint }> {
    return Promise.reject(new InquiryNotSupportedError(this.billerCode));
  }

  async pay(input: AdapterPayment): Promise<BillerResponse> {
    const res = await httpJson(`${this.baseUrl}/api/topups`, {
      method: 'POST',
      signal: input.signal,
      body: {
        ref: input.reference,
        msisdn: requireField(input.billFields, 'phoneNumber', 'msisdn'),
        amount_piasters: input.amountPiasters.toString(),
        callback_url: this.callbackUrl,
      },
    });
    if (res.status >= 500)
      throw new BillerUnavailableError(this.billerCode, `HTTP ${res.status}`);
    if (res.status === 202 || res.body?.status === 'ACCEPTED') {
      return {
        status: 'UNKNOWN',
        billerReference: res.body?.topup_id,
        message: 'Accepted by TopUpNet; waiting for callback',
      };
    }
    return this.mapFinal(res.body);
  }

  async queryStatus(input: AdapterQuery): Promise<BillerResponse> {
    const res = await httpJson(
      `${this.baseUrl}/api/topups/${encodeURIComponent(input.reference)}`,
      {
        signal: input.signal,
      },
    );
    if (res.status >= 500)
      throw new BillerUnavailableError(this.billerCode, `HTTP ${res.status}`);
    if (res.status === 404)
      return { status: 'UNKNOWN', message: 'TopUpNet has no record yet' };
    return this.mapFinal(res.body);
  }

  translateCallback(body: unknown): TranslatedCallback {
    const b = (body ?? {}) as Record<string, unknown>;
    const reference =
      typeof b.ref === 'string'
        ? b.ref
        : typeof b.reference === 'string'
          ? b.reference
          : '';
    if (!reference) throw new Error('TopUpNet callback without ref');
    const status = typeof b.status === 'string' ? b.status.toLowerCase() : '';
    return {
      reference,
      status:
        status === 'success'
          ? 'PAID'
          : status === 'failed'
            ? 'FAILED'
            : 'UNKNOWN',
      ...(typeof b.topup_id === 'string'
        ? { billerReference: b.topup_id }
        : {}),
      ...(typeof b.error_code === 'string' ? { errorCode: b.error_code } : {}),
      ...(typeof b.reason === 'string' ? { reason: b.reason } : {}),
    };
  }

  private mapFinal(body: any): BillerResponse {
    const status = String(body?.status ?? '').toUpperCase();
    if (status === 'SUCCESS')
      return { status: 'PAID', billerReference: body.topup_id };
    if (status === 'FAILED') {
      return {
        status: 'FAILED',
        errorCode: body.error_code,
        message: body.reason ?? 'TopUpNet could not complete the top-up',
      };
    }
    return { status: 'UNKNOWN', message: 'TopUpNet top-up still pending' };
  }
}
