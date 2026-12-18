import {
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../database/database.service.js';
import { ConfigService } from '../../shared/config.service.js';
import { Money } from '../../shared/money.js';
import {
  EVENT_BUS_PORT,
  type DomainEvent,
  type EventBusPort,
} from '../events/event-bus.js';
import type {
  NotificationPort,
  PaymentNotificationEvent,
} from '../payment-processing/ports.js';

export type NotificationChannel = 'SMS' | 'PUSH';
export type NotificationStatus = 'PENDING' | 'SENT' | 'UNDELIVERED';

export interface NotificationRecord {
  readonly id: string;
  readonly paymentId: string | null;
  readonly recipientAccountId: string;
  readonly type: 'COMPLETED' | 'FAILED' | 'REFUNDED';
  readonly channel: NotificationChannel;
  readonly message: string;
  status: NotificationStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  updatedAt: Date;
}

export interface NotificationProvider {
  send(record: NotificationRecord): Promise<void>;
}

export class ConsoleNotificationProvider implements NotificationProvider {
  private readonly logger = new Logger(ConsoleNotificationProvider.name);

  async send(record: NotificationRecord): Promise<void> {
    this.logger.log(
      `[${record.channel}] to=${record.recipientAccountId} type=${record.type} msg="${record.message}"`,
    );
  }
}

export function renderNotificationTemplate(
  event: PaymentNotificationEvent,
): string {
  const amount = Money.fromPiasters(event.amountPiasters).toEgpString();
  const total = Money.fromPiasters(event.totalPiasters).toEgpString();
  if (event.type === 'COMPLETED') {
    return `PayLink: Payment ${event.reference} succeeded. Bill: ${amount} EGP, Total: ${total} EGP.`;
  }
  const reason = event.reason ? ` Reason: ${event.reason}` : '';
  return `PayLink: Payment ${event.reference} failed; hold of ${total} EGP released.${reason}`;
}

export interface PaymentObserver {
  onPaymentEvent(event: PaymentNotificationEvent): Promise<void>;
}

@Injectable()
export class NotificationService
  implements NotificationPort, PaymentObserver, OnModuleInit
{
  private readonly logger = new Logger(NotificationService.name);
  private readonly records: NotificationRecord[] = [];
  private readonly provider: NotificationProvider;

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly database?: DatabaseService,
    @Optional() provider?: NotificationProvider,
    @Optional() @Inject(EVENT_BUS_PORT) private readonly eventBus?: EventBusPort,
  ) {
    this.provider = provider ?? new ConsoleNotificationProvider();
  }

  onModuleInit(): void {
    if (!this.eventBus || process.env.EVENT_BUS_WORKER !== 'true') {
      return;
    }
    const handler = async (evt: DomainEvent) => {
      const p = evt.payload;
      await this.dispatchLocal({
        paymentId: String(p.paymentId),
        recipientAccountId: String(p.recipientAccountId),
        reference: String(p.reference),
        type: evt.topic === 'payment.completed' ? 'COMPLETED' : 'FAILED',
        amountPiasters: BigInt(String(p.amountPiasters)),
        totalPiasters: BigInt(String(p.totalPiasters)),
        reason: typeof p.reason === 'string' ? p.reason : undefined,
        occurredAt: new Date(evt.occurredAt),
      });
    };
    this.eventBus.subscribe('payment.completed', handler);
    this.eventBus.subscribe('payment.failed', handler);
  }

  async notify(event: PaymentNotificationEvent): Promise<void> {
    await this.onPaymentEvent(event);
  }

  async onPaymentEvent(event: PaymentNotificationEvent): Promise<void> {
    if (event.type === 'UNKNOWN') {
      return;
    }
    const topic =
      event.type === 'COMPLETED' ? 'payment.completed' : 'payment.failed';

    if (this.eventBus && process.env.EVENT_BUS_ASYNC === 'true') {
      await this.eventBus.publish({
        id: randomUUID(),
        topic,
        occurredAt: event.occurredAt.toISOString(),
        payload: {
          paymentId: event.paymentId,
          recipientAccountId: event.recipientAccountId,
          reference: event.reference,
          amountPiasters: event.amountPiasters.toString(),
          totalPiasters: event.totalPiasters.toString(),
          reason: event.reason ?? null,
        },
      });
      return;
    }

    await this.dispatchLocal(event);
    await this.eventBus?.publish({
      id: randomUUID(),
      topic,
      occurredAt: event.occurredAt.toISOString(),
      payload: {
        paymentId: event.paymentId,
        recipientAccountId: event.recipientAccountId,
        reference: event.reference,
        amountPiasters: event.amountPiasters.toString(),
        totalPiasters: event.totalPiasters.toString(),
      },
    });
  }

  private async dispatchLocal(event: PaymentNotificationEvent): Promise<void> {
    if (event.type === 'UNKNOWN') {
      return;
    }
    const type: 'COMPLETED' | 'FAILED' = event.type;
    const message = renderNotificationTemplate(event);
    const channels: NotificationChannel[] = ['SMS', 'PUSH'];

    for (const channel of channels) {
      const record: NotificationRecord = {
        id: randomUUID(),
        paymentId: event.paymentId,
        recipientAccountId: event.recipientAccountId,
        type,
        channel,
        message,
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: event.occurredAt,
        updatedAt: event.occurredAt,
      };
      this.records.push(record);
      await this.persistInsert(record);
      await this.attemptSend(record, event.occurredAt);
    }
  }

  /**
   * Retries pending notifications up to `notification_max_retries` (default 3)
   * then marks them UNDELIVERED. Never throws so payment outcomes are never rolled back.
   */
  async retryPending(now = new Date()): Promise<{
    sent: number;
    pending: number;
    undelivered: number;
  }> {
    let sent = 0;
    let pending = 0;
    let undelivered = 0;

    for (const record of this.records) {
      if (record.status !== 'PENDING') continue;
      if (record.nextAttemptAt && record.nextAttemptAt.getTime() > now.getTime()) {
        pending += 1;
        continue;
      }
      const status = await this.attemptSend(record, now);
      if (status === 'SENT') sent += 1;
      else if (status === 'UNDELIVERED') undelivered += 1;
      else pending += 1;
    }

    return { sent, pending, undelivered };
  }

  getAll(): readonly NotificationRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  getByPaymentId(paymentId: string): readonly NotificationRecord[] {
    return this.records.filter((r) => r.paymentId === paymentId).map((r) => ({ ...r }));
  }

  private async attemptSend(
    record: NotificationRecord,
    now: Date,
  ): Promise<NotificationStatus> {
    const maxRetries = await this.configService.get<number>(
      'notification_max_retries',
      3,
    );
    try {
      record.attempts += 1;
      await this.provider.send(record);
      record.status = 'SENT';
      record.nextAttemptAt = null;
      record.updatedAt = now;
    } catch (error) {
      this.logger.warn(
        `Notification ${record.id} (${record.channel}) attempt ${record.attempts}/${maxRetries} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (record.attempts >= maxRetries) {
        record.status = 'UNDELIVERED';
        record.nextAttemptAt = null;
      } else {
        record.status = 'PENDING';
        record.nextAttemptAt = new Date(now.getTime() + record.attempts * 30_000);
      }
      record.updatedAt = now;
    }
    await this.persistUpdate(record);
    return record.status;
  }

  private async persistInsert(record: NotificationRecord): Promise<void> {
    if (!this.database) return;
    try {
      await this.database.query(
        `
          INSERT INTO notifications (
            id, payment_id, recipient_account_id, type, channel, status, attempts, next_attempt_at, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [
          record.id,
          record.paymentId,
          record.recipientAccountId,
          record.type,
          record.channel,
          record.status,
          record.attempts,
          record.nextAttemptAt,
          record.updatedAt,
        ],
      );
    } catch {
      // Never let notification persistence break payment completion
    }
  }

  private async persistUpdate(record: NotificationRecord): Promise<void> {
    if (!this.database) return;
    try {
      await this.database.query(
        `
          UPDATE notifications
          SET status = $2, attempts = $3, next_attempt_at = $4, updated_at = $5
          WHERE id = $1
        `,
        [
          record.id,
          record.status,
          record.attempts,
          record.nextAttemptAt,
          record.updatedAt,
        ],
      );
    } catch {
      // Never throw
    }
  }
}
