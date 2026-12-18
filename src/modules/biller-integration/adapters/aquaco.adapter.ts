import type {
  BillerEndpointConfig,
  ConfigService,
} from '../../../shared/config.service.js';
import type {
  BillerInquiryResponse,
  BillerResponse,
} from '../../payment-processing/ports.js';
import { fieldString, type BillerAdapter } from '../biller-adapter.interface.js';

function extractXmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match?.[1]?.trim();
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * AquaCo adapter: SOAP-style XML over HTTP with distinct field names and error codes.
 */
export class AquaCoAdapter implements BillerAdapter {
  readonly billerCode = 'AQUACO';

  constructor(private readonly configService: ConfigService) {}

  private async getConfig(): Promise<BillerEndpointConfig> {
    const registry =
      await this.configService.get<Record<string, BillerEndpointConfig>>(
        'billers_registry',
      );
    const cfg = registry[this.billerCode];
    if (!cfg) {
      throw new Error('Missing AquaCo configuration in billers_registry');
    }
    return cfg;
  }

  async inquire(
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerInquiryResponse> {
    const cfg = await this.getConfig();
    const accountNo = escapeXml(fieldString(fields, 'accountNumber'));
    const envelope = `<soap:Envelope><soap:Body><WaterInquiry><waterAccount>${accountNo}</waterAccount></WaterInquiry></soap:Body></soap:Envelope>`;
    const res = await fetch(`${cfg.baseUrl}/soap`, {
      method: 'POST',
      headers: { 'content-type': 'text/xml; charset=utf-8' },
      body: envelope,
      signal,
    });
    const xml = await res.text();
    if (!res.ok) {
      throw new Error(
        `AquaCo SOAP inquiry failed (${extractXmlTag(xml, 'faultcode') ?? res.status})`,
      );
    }
    const duePiasters = extractXmlTag(xml, 'duePiasters');
    if (!duePiasters || !/^\d+$/.test(duePiasters)) {
      throw new Error('AquaCo SOAP inquiry returned invalid duePiasters');
    }
    return { amountPiasters: BigInt(duePiasters) };
  }

  async pay(
    reference: string,
    amountPiasters: bigint,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const accountNo = escapeXml(fieldString(fields, 'accountNumber'));
    const ref = escapeXml(reference);
    const envelope = `<soap:Envelope><soap:Body><WaterPayment><txRef>${ref}</txRef><waterAccount>${accountNo}</waterAccount><sumPiasters>${amountPiasters.toString()}</sumPiasters></WaterPayment></soap:Body></soap:Envelope>`;
    const res = await fetch(`${cfg.baseUrl}/soap`, {
      method: 'POST',
      headers: { 'content-type': 'text/xml; charset=utf-8' },
      body: envelope,
      signal,
    });
    const xml = await res.text();
    const resultCode = extractXmlTag(xml, 'resultCode');
    const errCode = extractXmlTag(xml, 'errCode');
    const desc = extractXmlTag(xml, 'desc');
    const receiptNo = extractXmlTag(xml, 'receiptNo');

    if (res.ok && resultCode === 'OK') {
      return {
        status: 'PAID',
        billerReference: receiptNo,
        message: desc ?? 'Water bill settled',
      };
    }
    if (resultCode === 'DECLINED' || errCode) {
      return {
        status: 'FAILED',
        errorCode: errCode ?? 'AQUACO_DECLINED',
        message: desc ?? `AquaCo refused payment (${errCode ?? 'AQUACO_DECLINED'})`,
      };
    }
    return {
      status: 'UNKNOWN',
      message: desc ?? 'AquaCo returned ambiguous XML response',
    };
  }

  async query(reference: string, signal?: AbortSignal): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const envelope = `<soap:Envelope><soap:Body><WaterStatus><txRef>${escapeXml(reference)}</txRef></WaterStatus></soap:Body></soap:Envelope>`;
    const res = await fetch(`${cfg.baseUrl}/soap`, {
      method: 'POST',
      headers: { 'content-type': 'text/xml; charset=utf-8' },
      body: envelope,
      signal,
    });
    const xml = await res.text();
    const state = extractXmlTag(xml, 'state');
    if (state === 'PAID') {
      return { status: 'PAID', billerReference: extractXmlTag(xml, 'receiptNo') };
    }
    if (state === 'FAILED') {
      return {
        status: 'FAILED',
        errorCode: extractXmlTag(xml, 'errCode'),
        message: extractXmlTag(xml, 'desc'),
      };
    }
    return { status: 'UNKNOWN', message: extractXmlTag(xml, 'desc') };
  }
}
