import { egpToPiasters, piastersToEgp } from '../../../shared/money.js';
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
 * ElectroCo API v1: REST + JSON, amounts in pounds as decimal strings.
 *   GET  /v1/bills?meter_number=...        -> { amount_due: "350.00" }
 *   POST /v1/payments { reference, meter_number, amount } -> { status: "PAID"|"FAILED", electro_ref, error_code }
 *   GET  /v1/payments/:reference           -> { status: "PAID"|"FAILED"|"NOT_FOUND" }
 */
export class ElectroCoV1Adapter implements BillerAdapter {
  readonly billerCode = 'ELECTRO_CO';

  constructor(private readonly baseUrl: string) {}

  async inquire(input: AdapterInquiry): Promise<{ amountPiasters: bigint }> {
    const meter = requireField(input.billFields, 'meterNumber', 'meter');
    const res = await httpJson(
      `${this.baseUrl}/v1/bills?meter_number=${encodeURIComponent(meter)}`,
      { signal: input.signal },
    );
    if (res.status >= 500)
      throw new BillerUnavailableError(this.billerCode, `HTTP ${res.status}`);
    if (res.status !== 200)
      throw new Error(res.body?.message ?? `Bill not found for meter ${meter}`);
    return { amountPiasters: egpToPiasters(String(res.body.amount_due)) };
  }

  async pay(input: AdapterPayment): Promise<BillerResponse> {
    const res = await httpJson(`${this.baseUrl}/v1/payments`, {
      method: 'POST',
      signal: input.signal,
      body: {
        reference: input.reference,
        meter_number: requireField(input.billFields, 'meterNumber', 'meter'),
        amount: piastersToEgp(input.amountPiasters),
      },
    });
    return this.toResponse(res.status, res.body);
  }

  async queryStatus(input: AdapterQuery): Promise<BillerResponse> {
    const res = await httpJson(
      `${this.baseUrl}/v1/payments/${encodeURIComponent(input.reference)}`,
      { signal: input.signal },
    );
    if (res.status === 404 || res.body?.status === 'NOT_FOUND') {
      return {
        status: 'UNKNOWN',
        message: 'ElectroCo has no record of this payment yet',
      };
    }
    return this.toResponse(res.status, res.body);
  }

  private toResponse(status: number, body: any): BillerResponse {
    if (status >= 500)
      throw new BillerUnavailableError(this.billerCode, `HTTP ${status}`);
    if (body?.status === 'PAID')
      return { status: 'PAID', billerReference: body.electro_ref };
    if (body?.status === 'FAILED') {
      return {
        status: 'FAILED',
        errorCode: body.error_code,
        message:
          body.message ??
          `ElectroCo refused the payment (${body.error_code ?? 'no code'})`,
      };
    }
    return {
      status: 'UNKNOWN',
      message: `Unexpected ElectroCo answer (HTTP ${status})`,
    };
  }
}
