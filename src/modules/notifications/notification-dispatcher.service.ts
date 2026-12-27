import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { ConfigService } from '../config/config.service.js';
import { OutboxService, type OutboxEvent } from '../events/outbox.service.js';
import {
  channelsFromEnv,
  type NotificationChannel,
} from './notification-channels.js';
import {
  channelsFor,
  renderMessage,
  type PaymentEventPayload,
} from './notification-templates.js';

export const NOTIFICATION_CHANNELS = Symbol('NOTIFICATION_CHANNELS');

interface RetryConfig {
  maxRetries: number;
  delaysMs: number[];
}

/**
 * Notifications worker logic: turns payment events into one notification per
 * channel and delivers them. A failed delivery is retried `maxRetries` times
 * (3 by default) and then marked UNDELIVERED (FR-23).
 */
@Injectable()
export class NotificationDispatcher {
  private readonly logger = new Logger(NotificationDispatcher.name);
  private readonly channels: Map<string, NotificationChannel>;

  constructor(
    private readonly database: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly config: ConfigService,
    @Optional() @Inject(NOTIFICATION_CHANNELS) channels?: NotificationChannel[],
  ) {
    this.channels = new Map(
      (channels ?? channelsFromEnv()).map((c) => [c.channel, c]),
    );
  }

  /** One worker cycle: consume new events, then deliver due notifications. */
  async runOnce(): Promise<{ events: number; deliveries: number }> {
    const events = await this.outbox.consume('notifications', (e) =>
      this.createNotifications(e),
    );
    const deliveries = await this.deliverDue();
    return { events, deliveries };
  }

  async createNotifications(event: OutboxEvent): Promise<void> {
    const payload = event.payload as unknown as PaymentEventPayload;
    for (const channel of channelsFor(payload.type)) {
      await this.database.query(
        `INSERT INTO notifications (payment_id, recipient_account_id, type, channel, message, status, next_attempt_at)
         VALUES ($1, $2, $3, $4, $5, 'PENDING', NOW())
         ON CONFLICT (payment_id, type, channel) WHERE payment_id IS NOT NULL DO NOTHING`,
        [
          payload.paymentId,
          payload.recipientAccountId,
          payload.type,
          channel,
          renderMessage(payload, channel),
        ],
      );
    }
  }

  async deliverDue(limit = 50): Promise<number> {
    const retry = await this.retryConfig();
    let count = 0;
    for (let i = 0; i < limit; i += 1) {
      const done = await this.database.transaction(async (client) => {
        const result = await client.query<{
          id: string;
          channel: string;
          message: string;
          attempts: number;
          account_id: string;
          phone: string;
          email: string | null;
        }>(
          `SELECT n.id, n.channel, n.message, n.attempts, a.id AS account_id, a.phone, a.email
           FROM notifications n JOIN accounts a ON a.id = n.recipient_account_id
           WHERE n.status = 'PENDING' AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= NOW())
           ORDER BY n.next_attempt_at NULLS FIRST LIMIT 1 FOR UPDATE OF n SKIP LOCKED`,
        );
        const n = result.rows[0];
        if (!n) return false;
        const sender = this.channels.get(n.channel);
        try {
          if (!sender) throw new Error(`No sender for channel ${n.channel}`);
          await sender.send(
            { accountId: n.account_id, phone: n.phone, email: n.email },
            n.message,
          );
          await client.query(
            `UPDATE notifications SET status = 'SENT', attempts = attempts + 1, last_error = NULL,
               next_attempt_at = NULL, updated_at = NOW() WHERE id = $1`,
            [n.id],
          );
        } catch (error) {
          const attempts = n.attempts + 1; // first try + retries
          const exhausted = attempts > retry.maxRetries;
          const delay =
            retry.delaysMs[Math.min(attempts - 1, retry.delaysMs.length - 1)] ??
            60_000;
          await client.query(
            `UPDATE notifications SET attempts = $2, last_error = $3, updated_at = NOW(),
               status = $4, next_attempt_at = $5 WHERE id = $1`,
            [
              n.id,
              attempts,
              (error as Error).message,
              exhausted ? 'UNDELIVERED' : 'PENDING',
              exhausted ? null : new Date(Date.now() + delay),
            ],
          );
          if (exhausted)
            this.logger.warn(
              `Notification ${n.id} marked UNDELIVERED after ${attempts} attempts`,
            );
        }
        return true;
      });
      if (!done) break;
      count += 1;
    }
    return count;
  }

  private async retryConfig(): Promise<RetryConfig> {
    try {
      const c = await this.config.get<RetryConfig>('notification_retry');
      return {
        maxRetries: c.maxRetries ?? 3,
        delaysMs: c.delaysMs ?? [30_000, 60_000, 120_000],
      };
    } catch {
      return { maxRetries: 3, delaysMs: [30_000, 60_000, 120_000] };
    }
  }
}
