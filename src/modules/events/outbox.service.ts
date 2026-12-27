import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service.js';

export type Topic = 'notifications' | 'reconciliation';

export interface OutboxEvent {
  readonly id: string;
  readonly topic: Topic;
  readonly eventType: string;
  readonly aggregateId: string | null;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
}

/**
 * Event bus between the API and the worker services, implemented as a
 * transactional outbox table in PostgreSQL (docs/adr/0002). Publishers insert
 * rows; each worker claims rows of its topic with FOR UPDATE SKIP LOCKED, so
 * several worker replicas can run safely and nothing is lost if a worker is down.
 */
@Injectable()
export class OutboxService {
  constructor(private readonly database: DatabaseService) {}

  async publish(
    topic: Topic,
    eventType: string,
    aggregateId: string | null,
    payload: Record<string, unknown>,
    client?: PoolClient,
  ): Promise<string> {
    const sql = `INSERT INTO outbox_events (topic, event_type, aggregate_id, payload)
                 VALUES ($1, $2, $3, $4) RETURNING id`;
    const values = [topic, eventType, aggregateId, JSON.stringify(payload)];
    const result = client
      ? await client.query<{ id: string }>(sql, values)
      : await this.database.query<{ id: string }>(sql, values);
    return result.rows[0].id;
  }

  /**
   * Claims up to `limit` due events and runs the handler for each inside its own
   * transaction. A failing handler is retried with backoff, then marked FAILED.
   */
  async consume(
    topic: Topic,
    handler: (event: OutboxEvent) => Promise<void>,
    limit = 20,
    maxAttempts = 5,
  ): Promise<number> {
    let handled = 0;
    for (let i = 0; i < limit; i += 1) {
      const processed = await this.database.transaction(async (client) => {
        const result = await client.query<{
          id: string;
          topic: Topic;
          event_type: string;
          aggregate_id: string | null;
          payload: Record<string, unknown>;
          attempts: number;
        }>(
          `SELECT id, topic, event_type, aggregate_id, payload, attempts FROM outbox_events
           WHERE topic = $1 AND status = 'PENDING' AND available_at <= NOW()
           ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [topic],
        );
        const row = result.rows[0];
        if (!row) return false;
        try {
          await handler({
            id: row.id,
            topic: row.topic,
            eventType: row.event_type,
            aggregateId: row.aggregate_id,
            payload: row.payload,
            attempts: row.attempts,
          });
          await client.query(
            `UPDATE outbox_events SET status = 'PROCESSED', processed_at = NOW(), attempts = attempts + 1 WHERE id = $1`,
            [row.id],
          );
        } catch (error) {
          const attempts = row.attempts + 1;
          await client.query(
            `UPDATE outbox_events
             SET attempts = $2, last_error = $3,
                 status = CASE WHEN $2 >= $4 THEN 'FAILED' ELSE 'PENDING' END,
                 available_at = NOW() + make_interval(secs => $2 * 5)
             WHERE id = $1`,
            [row.id, attempts, (error as Error).message, maxAttempts],
          );
        }
        return true;
      });
      if (!processed) break;
      handled += 1;
    }
    return handled;
  }
}
