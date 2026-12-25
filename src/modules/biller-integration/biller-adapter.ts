import type {
  BillerResponse,
  BillerStatus,
} from '../payment-processing/ports.js';

/**
 * One adapter per biller hides its protocol (REST JSON, SOAP XML, async REST,
 * batch CSV) behind the same interface (pattern: Adapter). The rest of PayLink
 * only ever sees piasters and PAID / FAILED / UNKNOWN.
 */
export interface BillerAdapter {
  readonly billerCode: string;
  inquire(input: AdapterInquiry): Promise<{ amountPiasters: bigint }>;
  pay(input: AdapterPayment): Promise<BillerResponse>;
  queryStatus(input: AdapterQuery): Promise<BillerResponse>;
  /** Translates a biller callback body into PayLink's callback model (async billers only). */
  translateCallback?(body: unknown): TranslatedCallback;
}

export interface AdapterInquiry {
  readonly serviceCode: string;
  readonly billFields: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface AdapterPayment {
  readonly reference: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly billFields: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface AdapterQuery {
  readonly reference: string;
  readonly serviceCode: string;
  readonly signal?: AbortSignal;
}

export interface TranslatedCallback {
  readonly reference: string;
  readonly status: BillerStatus;
  readonly billerReference?: string;
  readonly errorCode?: string;
  readonly reason?: string;
}

export class BillerUnavailableError extends Error {
  constructor(billerCode: string, detail: string) {
    super(`Biller ${billerCode} unavailable: ${detail}`);
    this.name = 'BillerUnavailableError';
  }
}

export class InquiryNotSupportedError extends Error {
  constructor(billerCode: string) {
    super(
      `Biller ${billerCode} has no live bill inquiry; enter the amount manually`,
    );
    this.name = 'InquiryNotSupportedError';
  }
}

export function requireField(
  fields: Record<string, unknown>,
  ...names: string[]
): string {
  for (const name of names) {
    const value = fields[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  throw new Error(`Missing bill field: ${names[0]}`);
}

/** fetch with a JSON body/response and a clear error for non-2xx answers. */
export async function httpJson(
  url: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<{ status: number; body: any }> {
  const bodyText =
    init.body === undefined ? undefined : JSON.stringify(init.body);
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(bodyText !== undefined ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    body: bodyText,
    signal: init.signal,
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}
