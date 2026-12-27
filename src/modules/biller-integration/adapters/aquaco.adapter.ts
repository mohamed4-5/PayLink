import { egpToPiasters, piastersToEgp } from '../../../shared/money.js';
import type { BillerResponse } from '../../payment-processing/ports.js';
import {
  BillerUnavailableError,
  requireField,
  type AdapterInquiry,
  type AdapterPayment,
  type AdapterQuery,
  type BillerAdapter,
} from '../biller-adapter.js';

/** AquaCo result codes and the reason shown to the customer. */
export const AQUACO_ERRORS: Readonly<Record<string, string>> = {
  '14': 'Water account number not found',
  '51': 'Amount is higher than the water bill',
  '57': 'Water account is closed',
  '96': 'AquaCo system error',
};

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function xmlValue(xml: string, tag: string): string | null {
  const match = new RegExp(`<(?:\\w+:)?${tag}>([^<]*)</(?:\\w+:)?${tag}>`).exec(
    xml,
  );
  return match ? match[1].trim() : null;
}

/**
 * AquaCo: SOAP-style XML over HTTP POST /soap, slow (2-4 s), its own field
 * names (AccountNo, TxnRef, AmountDue) and result codes ("00" = success).
 */
export class AquaCoAdapter implements BillerAdapter {
  readonly billerCode = 'AQUA_CO';

  constructor(private readonly baseUrl: string) {}

  async inquire(input: AdapterInquiry): Promise<{ amountPiasters: bigint }> {
    const account = requireField(
      input.billFields,
      'accountNumber',
      'customerNumber',
    );
    const xml = await this.soap(
      'InquireBill',
      `<aq:AccountNo>${xmlEscape(account)}</aq:AccountNo>`,
      input.signal,
    );
    const code = xmlValue(xml, 'ResultCode');
    if (code !== '00')
      throw new Error(AQUACO_ERRORS[code ?? ''] ?? `AquaCo error ${code}`);
    return { amountPiasters: egpToPiasters(xmlValue(xml, 'AmountDue') ?? '') };
  }

  async pay(input: AdapterPayment): Promise<BillerResponse> {
    const account = requireField(
      input.billFields,
      'accountNumber',
      'customerNumber',
    );
    const xml = await this.soap(
      'PayBill',
      `<aq:TxnRef>${xmlEscape(input.reference)}</aq:TxnRef>` +
        `<aq:AccountNo>${xmlEscape(account)}</aq:AccountNo>` +
        `<aq:Amount>${piastersToEgp(input.amountPiasters)}</aq:Amount>`,
      input.signal,
    );
    return this.toResponse(xml);
  }

  async queryStatus(input: AdapterQuery): Promise<BillerResponse> {
    const xml = await this.soap(
      'QueryPayment',
      `<aq:TxnRef>${xmlEscape(input.reference)}</aq:TxnRef>`,
      input.signal,
    );
    if (xmlValue(xml, 'ResultCode') === '25') {
      return {
        status: 'UNKNOWN',
        message: 'AquaCo has no record of this payment yet',
      };
    }
    return this.toResponse(xml);
  }

  private toResponse(xml: string): BillerResponse {
    const code = xmlValue(xml, 'ResultCode');
    if (code === '00')
      return {
        status: 'PAID',
        billerReference: xmlValue(xml, 'AquaRef') ?? undefined,
      };
    if (code === '96' || code === null) {
      return {
        status: 'UNKNOWN',
        message: 'AquaCo system error; result unknown',
      };
    }
    return {
      status: 'FAILED',
      errorCode: `AQUA-${code}`,
      message:
        AQUACO_ERRORS[code] ?? `AquaCo refused the payment (code ${code})`,
    };
  }

  private async soap(
    action: string,
    inner: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const envelope =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="urn:aquaco:billing">` +
      `<soapenv:Body><aq:${action}Request>${inner}</aq:${action}Request></soapenv:Body></soapenv:Envelope>`;
    const response = await fetch(`${this.baseUrl}/soap`, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset=utf-8',
        soapaction: `urn:aquaco:billing#${action}`,
      },
      body: envelope,
      signal,
    });
    const text = await response.text();
    if (response.status >= 500 && !text.includes('ResultCode')) {
      throw new BillerUnavailableError(
        this.billerCode,
        `HTTP ${response.status}`,
      );
    }
    return text;
  }
}
