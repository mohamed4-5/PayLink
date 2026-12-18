import { Injectable } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type {
  BillerGatewayPort,
  BillerInquiryRequest,
  BillerInquiryResponse,
  BillerPayRequest,
  BillerQueryRequest,
  BillerResponse,
} from '../payment-processing/ports.js';
import type { BillerAdapter, TranslatedCallback } from './biller-adapter.js';
import { BillerAdapterFactory } from './biller-adapter.factory.js';
import {
  billerConfigFromEnv,
  type BillerIntegrationConfig,
} from './biller-integration.config.js';

/**
 * BillerGatewayPort implementation: routes each call to the adapter of the
 * biller. Each biller has its own adapter and timeout (applied by the
 * orchestrator), so one biller being down cannot block the others.
 */
@Injectable()
export class BillerGatewayService implements BillerGatewayPort {
  private readonly factory: BillerAdapterFactory;
  private readonly config: BillerIntegrationConfig;

  constructor() {
    this.config = billerConfigFromEnv();
    this.factory = new BillerAdapterFactory(this.config);
  }

  /** Registers an adapter at runtime (used for plugging in a new biller). */
  registerAdapter(adapter: BillerAdapter): void {
    this.factory.register(adapter);
  }

  inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    return this.factory.get(request.billerCode).inquire({
      serviceCode: request.serviceCode,
      billFields: request.billFields,
      signal: request.signal,
    });
  }

  pay(request: BillerPayRequest): Promise<BillerResponse> {
    return this.factory.get(request.billerCode).pay(request);
  }

  queryStatus(request: BillerQueryRequest): Promise<BillerResponse> {
    return this.factory.get(request.billerCode).queryStatus(request);
  }

  /** Checks the shared callback token and turns a biller callback into PayLink's model. */
  translateCallback(
    billerCode: string,
    token: string | undefined,
    body: unknown,
  ): TranslatedCallback {
    const expected = Buffer.from(this.config.callbackToken);
    const given = Buffer.from(token ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new CallbackAuthError();
    }
    const adapter = this.factory.get(billerCode);
    if (adapter.translateCallback) return adapter.translateCallback(body);
    // Billers without their own format send PayLink's canonical callback body.
    const b = (body ?? {}) as Record<string, unknown>;
    return {
      reference: typeof b.reference === 'string' ? b.reference : '',
      status: (b.status as TranslatedCallback['status']) ?? 'UNKNOWN',
      ...(typeof b.billerReference === 'string'
        ? { billerReference: b.billerReference }
        : {}),
      ...(typeof b.reason === 'string' ? { reason: b.reason } : {}),
    };
  }
}

export class CallbackAuthError extends Error {
  constructor() {
    super('Invalid biller callback token');
    this.name = 'CallbackAuthError';
  }
}
