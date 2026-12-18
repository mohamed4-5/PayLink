import type {
  BillerEndpointConfig,
  ConfigService,
} from '../../../shared/config.service.js';
import { Money } from '../../../shared/money.js';
import type {
  BillerInquiryResponse,
  BillerResponse,
} from '../../payment-processing/ports.js';
import { fieldString, type BillerAdapter } from '../biller-adapter.interface.js';

/**
 * ElectroCo API v1 adapter (REST/JSON, amounts in EGP pounds, unsigned requests).
 */
export class ElectroCoAdapter implements BillerAdapter {
  readonly billerCode = 'ELECTROCO';

  constructor(private readonly configService: ConfigService) {}

  private async getConfig(): Promise<BillerEndpointConfig> {
    const registry =
      await this.configService.get<Record<string, BillerEndpointConfig>>(
        'billers_registry',
      );
    const cfg = registry[this.billerCode];
    if (!cfg) {
      throw new Error('Missing ElectroCo configuration in billers_registry');
    }
    return cfg;
  }

  async inquire(
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerInquiryResponse> {
    const cfg = await this.getConfig();
    const res = await fetch(`${cfg.baseUrl}/v1/inquire`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        meterNumber: fieldString(fields, 'meterNumber'),
      }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`ElectroCo inquire failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { amountEgp: string };
    return { amountPiasters: Money.egp(String(body.amountEgp)).toPiasters() };
  }

  async pay(
    reference: string,
    amountPiasters: bigint,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const amountEgp = Money.fromPiasters(amountPiasters).toEgpString();
    const res = await fetch(`${cfg.baseUrl}/v1/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ref: reference,
        meterNumber: fieldString(fields, 'meterNumber'),
        amountEgp,
      }),
      signal,
    });
    const body = (await res.json()) as {
      status: string;
      billerRef?: string;
      errorCode?: string;
      message?: string;
    };
    if (res.ok && body.status === 'PAID') {
      return {
        status: 'PAID',
        billerReference: body.billerRef,
        message: body.message ?? 'Confirmed by ElectroCo',
      };
    }
    if (body.status === 'FAILED') {
      return {
        status: 'FAILED',
        errorCode: body.errorCode ?? 'ELECTROCO_REFUSED',
        message: body.message ?? 'Refused by ElectroCo',
      };
    }
    return {
      status: 'UNKNOWN',
      errorCode: body.errorCode,
      message: body.message ?? 'ElectroCo returned unknown status',
    };
  }

  async query(reference: string, signal?: AbortSignal): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const res = await fetch(
      `${cfg.baseUrl}/v1/status/${encodeURIComponent(reference)}`,
      { method: 'GET', signal },
    );
    if (!res.ok) {
      return { status: 'UNKNOWN', message: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      status: 'PAID' | 'FAILED' | 'UNKNOWN';
      billerRef?: string;
      errorCode?: string;
      message?: string;
    };
    return {
      status: body.status,
      billerReference: body.billerRef,
      errorCode: body.errorCode,
      message: body.message,
    };
  }
}
