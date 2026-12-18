import type {
  BillerInquiryResponse,
  BillerResponse,
} from '../payment-processing/ports.js';

export interface BillerAdapter {
  readonly billerCode: string;
  inquire(
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerInquiryResponse>;
  pay(
    reference: string,
    amountPiasters: bigint,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BillerResponse>;
  query(reference: string, signal?: AbortSignal): Promise<BillerResponse>;
}

export function fieldString(
  fields: Record<string, unknown>,
  key: string,
): string {
  const value = fields[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') {
    return value.toString();
  }
  return '';
}
