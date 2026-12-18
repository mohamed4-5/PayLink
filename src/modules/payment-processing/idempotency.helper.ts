import { createHash } from 'node:crypto';
import { InvalidPaymentRequestError } from './ports.js';

export interface IdempotentPayloadInput {
  readonly customerAccountId: string;
  readonly agentAccountId?: string | null;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly billFields: Record<string, unknown>;
}

export type IdempotencyDecision =
  | { readonly status: 'EXPIRED' }
  | { readonly status: 'CONFLICT'; readonly existingHash: string }
  | { readonly status: 'IN_PROGRESS' }
  | { readonly status: 'REPLAY'; readonly paymentId: string };

function canonicalSerialize(value: unknown): string {
  if (typeof value === 'bigint') {
    return JSON.stringify(`${value.toString()}n`);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InvalidPaymentRequestError(
        'Non-finite numeric value is not permitted in payment payload',
      );
    }
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new InvalidPaymentRequestError(
        'Invalid Date is not permitted in payment payload',
      );
    }
    return JSON.stringify(value.toISOString());
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? 'null' : canonicalSerialize(item)))
      .join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`)
    .join(',')}}`;
}

export function canonicalRequestHash(payload: IdempotentPayloadInput): string {
  const canonical = canonicalSerialize({
    customerAccountId: payload.customerAccountId,
    agentAccountId: payload.agentAccountId ?? null,
    billerCode: payload.billerCode.trim().toUpperCase(),
    serviceCode: payload.serviceCode.trim().toUpperCase(),
    amountPiasters: payload.amountPiasters,
    billFields: payload.billFields,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class IdempotencyHelper {
  static scopeKey(customerAccountId: string, idempotencyKey: string): string {
    return `${customerAccountId.trim()}::${idempotencyKey.trim()}`;
  }

  static evaluateExisting(params: {
    readonly existingHash: string;
    readonly incomingHash: string;
    readonly paymentId: string | null;
    readonly expiresAt: Date;
    readonly now: Date;
  }): IdempotencyDecision {
    if (params.expiresAt.getTime() <= params.now.getTime()) {
      return { status: 'EXPIRED' };
    }
    if (params.existingHash !== params.incomingHash) {
      return { status: 'CONFLICT', existingHash: params.existingHash };
    }
    if (!params.paymentId) {
      return { status: 'IN_PROGRESS' };
    }
    return { status: 'REPLAY', paymentId: params.paymentId };
  }
}
