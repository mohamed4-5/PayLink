import { piastersToEgp } from '../../shared/money.js';

export type NotificationType = 'COMPLETED' | 'FAILED' | 'UNKNOWN';
export type Channel = 'SMS' | 'PUSH' | 'EMAIL';

export interface PaymentEventPayload {
  readonly paymentId: string;
  readonly reference: string;
  readonly recipientAccountId: string;
  readonly type: NotificationType;
  readonly amountPiasters: string;
  readonly totalPiasters: string;
  readonly reason?: string;
}

/** Message templates (FR-22: amount and reference on success, a clear reason on failure). */
export function renderMessage(
  event: PaymentEventPayload,
  channel: Channel,
): string {
  const total = piastersToEgp(BigInt(event.totalPiasters));
  const amount = piastersToEgp(BigInt(event.amountPiasters));
  switch (event.type) {
    case 'COMPLETED':
      return channel === 'PUSH'
        ? `Payment of ${amount} EGP completed (ref ${event.reference}).`
        : `PayLink: your payment of ${amount} EGP (total ${total} EGP incl. fee) was completed. Ref ${event.reference}.`;
    case 'FAILED':
      return `PayLink: your payment ${event.reference} failed: ${event.reason ?? 'the biller refused it'}. ${total} EGP was returned to your wallet.`;
    case 'UNKNOWN':
      return `PayLink: your payment ${event.reference} is being processed. We will notify you of the result; your ${total} EGP is on hold.`;
  }
}

/** Channels to use per event (FR-22: SMS + push on completion and failure). */
export function channelsFor(type: NotificationType): Channel[] {
  return type === 'UNKNOWN' ? ['PUSH'] : ['SMS', 'PUSH'];
}
