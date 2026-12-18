import { Injectable } from '@nestjs/common';
import { OutboxService } from '../events/outbox.service.js';
import type {
  NotificationPort,
  PaymentNotificationEvent,
} from '../payment-processing/ports.js';

/**
 * NotificationPort used by payment processing (pattern: Observer). The payment
 * module only announces "payment completed/failed/unknown"; it does not know
 * about SMS or push. The event goes to the outbox and the notifications worker
 * reacts to it, so an SMS outage never blocks a payment (hard case 5).
 */
@Injectable()
export class OutboxNotificationPublisher implements NotificationPort {
  constructor(private readonly outbox: OutboxService) {}

  async notify(event: PaymentNotificationEvent): Promise<void> {
    await this.outbox.publish(
      'notifications',
      `payment.${event.type.toLowerCase()}`,
      event.paymentId,
      {
        paymentId: event.paymentId,
        reference: event.reference,
        recipientAccountId: event.recipientAccountId,
        type: event.type,
        amountPiasters: event.amountPiasters.toString(),
        totalPiasters: event.totalPiasters.toString(),
        ...(event.reason ? { reason: event.reason } : {}),
        occurredAt: event.occurredAt.toISOString(),
      },
    );
  }
}
