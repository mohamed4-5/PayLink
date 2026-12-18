import type {
  BillerEndpointConfig,
  ConfigService,
} from '../../../shared/config.service.js';
import type {
  BillerInquiryResponse,
  BillerResponse,
} from '../../payment-processing/ports.js';
import { fieldString, type BillerAdapter } from '../biller-adapter.interface.js';

/**
 * TopUpNet adapter: asynchronous REST/JSON biller.
 * Initial `pay` replies "accepted" -> returns UNKNOWN so payment stays HELD until callback arrives.
 */
export class TopUpNetAdapter implements BillerAdapter {
  readonly billerCode = 'TOPUPNET';

  constructor(private readonly configService: ConfigService) {}

  private async getConfig(): Promise<BillerEndpointConfig> {
    const registry =
      await this.configService.get<Record<string, BillerEndpointConfig>>(
        'billers_registry',
      );
    const cfg = registry[this.billerCode];
    if (!cfg) {
      throw new Error('Missing TopUpNet configuration in billers_registry');
    }
    return cfg;
  }

  async inquire(
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerInquiryResponse> {
    const cfg = await this.getConfig();
    const res = await fetch(`${cfg.baseUrl}/v1/topup/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber: fieldString(fields, 'phoneNumber') }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`TopUpNet quote failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { amountPiasters: string };
    return { amountPiasters: BigInt(body.amountPiasters) };
  }

  async pay(
    reference: string,
    amountPiasters: bigint,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const res = await fetch(`${cfg.baseUrl}/v1/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        reference,
        phoneNumber: fieldString(fields, 'phoneNumber'),
        amountPiasters: amountPiasters.toString(),
        callbackUrl: `${process.env.CALLBACK_BASE_URL ?? 'http://app:3000'}/payments/callbacks/TOPUPNET`,
      }),
      signal,
    });
    const body = (await res.json()) as {
      status: string;
      billerReference?: string;
      errorCode?: string;
      message?: string;
    };
    if (body.status === 'ACCEPTED' || body.status === 'PENDING') {
      return {
        status: 'UNKNOWN',
        billerReference: body.billerReference,
        message: body.message ?? 'Accepted by TopUpNet; awaiting async callback',
      };
    }
    if (body.status === 'PAID') {
      return {
        status: 'PAID',
        billerReference: body.billerReference,
        message: body.message,
      };
    }
    if (body.status === 'FAILED') {
      return {
        status: 'FAILED',
        errorCode: body.errorCode ?? 'TOPUPNET_FAILED',
        message: body.message ?? 'TopUpNet rejected top-up',
      };
    }
    return { status: 'UNKNOWN', message: body.message ?? 'Pending TopUpNet result' };
  }

  async query(reference: string, signal?: AbortSignal): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const res = await fetch(
      `${cfg.baseUrl}/v1/topup/${encodeURIComponent(reference)}`,
      { method: 'GET', signal },
    );
    if (!res.ok) {
      return { status: 'UNKNOWN', message: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      status: 'PAID' | 'FAILED' | 'UNKNOWN';
      billerReference?: string;
      errorCode?: string;
      message?: string;
    };
    return {
      status: body.status,
      billerReference: body.billerReference,
      errorCode: body.errorCode,
      message: body.message,
    };
  }
}
