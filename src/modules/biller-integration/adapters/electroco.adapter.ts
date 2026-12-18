import { createHmac } from 'node:crypto';
import type {
  BillerEndpointConfig,
  ConfigService,
} from '../../../shared/config.service.js';
import type {
  BillerInquiryResponse,
  BillerResponse,
} from '../../payment-processing/ports.js';
import { fieldString, type BillerAdapter } from '../biller-adapter.interface.js';

export function signElectroCoV2(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
}

/**
 * ElectroCo API v2 adapter:
 * - Endpoints moved to /v2/*
 * - Field names: meter_id, clientTxId, amount_piasters, provider_tx_id, code
 * - Amounts are integer PIASTERS (never EGP pounds)
 * - Every request is signed with HMAC-SHA256 using shared secret from config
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

  private buildSignedHeaders(
    cfg: BillerEndpointConfig,
    rawBody: string,
  ): Record<string, string> {
    const secret = cfg.signingSecret;
    if (!secret) {
      throw new Error(
        'Missing ElectroCo v2 signingSecret in billers_registry.ELECTROCO',
      );
    }
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signElectroCoV2(secret, timestamp, rawBody);
    return {
      'content-type': 'application/json',
      'x-electroco-version': 'v2',
      'x-electroco-timestamp': timestamp,
      'x-electroco-signature': signature,
    };
  }

  async inquire(
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerInquiryResponse> {
    const cfg = await this.getConfig();
    const rawBody = JSON.stringify({
      meter_id: fieldString(fields, 'meterNumber'),
    });
    const res = await fetch(`${cfg.baseUrl}/v2/bills/query`, {
      method: 'POST',
      headers: this.buildSignedHeaders(cfg, rawBody),
      body: rawBody,
      signal,
    });
    if (!res.ok) {
      throw new Error(`ElectroCo v2 inquire failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { due_piasters: string | number };
    const due = String(body.due_piasters);
    if (!/^\d+$/.test(due)) {
      throw new Error(`ElectroCo v2 returned invalid due_piasters: ${due}`);
    }
    return { amountPiasters: BigInt(due) };
  }

  async pay(
    reference: string,
    amountPiasters: bigint,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const rawBody = JSON.stringify({
      clientTxId: reference,
      meter_id: fieldString(fields, 'meterNumber'),
      amount_piasters: amountPiasters.toString(),
    });
    const res = await fetch(`${cfg.baseUrl}/v2/bills/pay`, {
      method: 'POST',
      headers: this.buildSignedHeaders(cfg, rawBody),
      body: rawBody,
      signal,
    });
    const body = (await res.json()) as {
      outcome: string;
      provider_tx_id?: string;
      code?: string;
      detail?: string;
    };
    if (res.ok && body.outcome === 'PAID') {
      return {
        status: 'PAID',
        billerReference: body.provider_tx_id,
        message: body.detail ?? 'Confirmed by ElectroCo v2',
      };
    }
    if (body.outcome === 'FAILED') {
      return {
        status: 'FAILED',
        errorCode: body.code ?? 'ELECTROCO_V2_REFUSED',
        message: body.detail ?? 'Refused by ElectroCo v2',
      };
    }
    return {
      status: 'UNKNOWN',
      errorCode: body.code,
      message: body.detail ?? 'ElectroCo v2 returned unknown outcome',
    };
  }

  async query(reference: string, signal?: AbortSignal): Promise<BillerResponse> {
    const cfg = await this.getConfig();
    const res = await fetch(
      `${cfg.baseUrl}/v2/bills/tx/${encodeURIComponent(reference)}`,
      {
        method: 'GET',
        headers: this.buildSignedHeaders(cfg, ''),
        signal,
      },
    );
    if (!res.ok) {
      return { status: 'UNKNOWN', message: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      outcome: 'PAID' | 'FAILED' | 'UNKNOWN';
      provider_tx_id?: string;
      code?: string;
      detail?: string;
    };
    return {
      status: body.outcome,
      billerReference: body.provider_tx_id,
      errorCode: body.code,
      message: body.detail,
    };
  }
}
