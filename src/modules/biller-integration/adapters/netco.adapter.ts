import type { BillerResponse } from '../../payment-processing/ports.js';
import {
  InquiryNotSupportedError,
  type AdapterPayment,
  type BillerAdapter,
} from '../biller-adapter.js';

/**
 * NetCo (optional biller): no live API. Payments are queued for the daily
 * batch CSV file (GET /admin/billers/NET_CO/batch-file) and stay Unknown with
 * the money held until NetCo's result file is imported through reconciliation.
 */
export class NetCoBatchAdapter implements BillerAdapter {
  readonly billerCode = 'NET_CO';

  inquire(): Promise<{ amountPiasters: bigint }> {
    return Promise.reject(new InquiryNotSupportedError(this.billerCode));
  }

  pay(input: AdapterPayment): Promise<BillerResponse> {
    return Promise.resolve({
      status: 'UNKNOWN',
      message: `Queued ${input.reference} for the NetCo daily batch file`,
    });
  }

  queryStatus(): Promise<BillerResponse> {
    return Promise.resolve({
      status: 'UNKNOWN',
      message: 'NetCo results arrive in the next-morning result file',
    });
  }
}
