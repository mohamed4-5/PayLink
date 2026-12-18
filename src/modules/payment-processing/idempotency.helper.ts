import { createHash } from 'node:crypto';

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

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = stableValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return typeof value === 'bigint' ? value.toString() : value;
}

export function canonicalRequestHash(payload: IdempotentPayloadInput): string {
  const canonical = JSON.stringify(
    stableValue({
      customerAccountId: payload.customerAccountId,
      agentAccountId: payload.agentAccountId ?? null,
      billerCode: payload.billerCode.trim().toUpperCase(),
      serviceCode: payload.serviceCode.trim().toUpperCase(),
      amountPiasters: payload.amountPiasters.toString(),
      billFields: payload.billFields,
    }),
  );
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
