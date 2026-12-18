import { describe, expect, it } from 'vitest';
import { ConfigService } from '../../shared/config.service.js';
import {
  NotificationService,
  type NotificationProvider,
} from './notification.service.js';

describe('NotificationService (Observer pattern + 3x retry)', () => {
  it('sends SMS and PUSH notifications on COMPLETED and FAILED events', async () => {
    const sent: string[] = [];
    const provider: NotificationProvider = {
      send: async (record) => {
        sent.push(`${record.channel}:${record.type}`);
      },
    };
    const svc = new NotificationService(new ConfigService(), undefined, provider);
    await svc.onPaymentEvent({
      paymentId: 'p1',
      reference: 'PAY-1',
      recipientAccountId: 'acc-1',
      type: 'COMPLETED',
      amountPiasters: 10000n,
      totalPiasters: 10250n,
      occurredAt: new Date('2026-12-18T10:00:00Z'),
    });
    expect(sent).toEqual(['SMS:COMPLETED', 'PUSH:COMPLETED']);
    expect(svc.getByPaymentId('p1').every((n) => n.status === 'SENT')).toBe(true);
  });

  it('retries failed notifications 3 times then marks UNDELIVERED without throwing', async () => {
    const provider: NotificationProvider = {
      send: async () => {
        throw new Error('SMS gateway unreachable');
      },
    };
    const svc = new NotificationService(new ConfigService(), undefined, provider);
    const t0 = new Date('2026-12-18T10:00:00Z');
    await svc.onPaymentEvent({
      paymentId: 'p2',
      reference: 'PAY-2',
      recipientAccountId: 'acc-1',
      type: 'FAILED',
      amountPiasters: 10000n,
      totalPiasters: 10250n,
      reason: 'AQ_REFUSED',
      occurredAt: t0,
    });

    // Attempt 1 failed -> PENDING
    expect(svc.getByPaymentId('p2').every((n) => n.attempts === 1 && n.status === 'PENDING')).toBe(true);

    // Attempt 2
    await svc.retryPending(new Date(t0.getTime() + 60_000));
    expect(svc.getByPaymentId('p2').every((n) => n.attempts === 2 && n.status === 'PENDING')).toBe(true);

    // Attempt 3 -> UNDELIVERED
    await svc.retryPending(new Date(t0.getTime() + 180_000));
    expect(svc.getByPaymentId('p2').every((n) => n.attempts === 3 && n.status === 'UNDELIVERED')).toBe(true);
  });
});
