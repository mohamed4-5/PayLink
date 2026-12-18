import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service.js';

export interface AuditRecordInput {
  readonly actorAccountId?: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly reason?: string;
  readonly createdAt?: Date;
}

export interface AuditLogEntry {
  readonly id: string;
  readonly actorAccountId: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly reason: string | null;
  readonly createdAt: Date;
}

/**
 * Append-only audit log service backing both domain services and PaymentProcessing AuditPort.
 */
@Injectable()
export class AuditService {
  private readonly memoryLogs: AuditLogEntry[] = [];

  constructor(@Optional() private readonly database?: DatabaseService) {}

  async record(
    input: AuditRecordInput,
    client?: PoolClient,
  ): Promise<AuditLogEntry> {
    const id = randomUUID();
    const createdAt = input.createdAt ?? new Date();
    const entry: AuditLogEntry = {
      id,
      actorAccountId: input.actorAccountId ?? null,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      reason: input.reason ?? null,
      createdAt,
    };

    const queryText = `
      INSERT INTO audit_logs (
        id,
        actor_account_id,
        action,
        target_type,
        target_id,
        reason,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `;
    const values = [
      entry.id,
      entry.actorAccountId,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.reason,
      entry.createdAt,
    ];

    if (client) {
      await client.query(queryText, values);
      return entry;
    }

    if (this.database) {
      await this.database.query(queryText, values);
      return entry;
    }

    this.memoryLogs.push(entry);
    return entry;
  }

  async list(limit = 100): Promise<AuditLogEntry[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    if (this.database) {
      const result = await this.database.query<{
        id: string;
        actor_account_id: string | null;
        action: string;
        target_type: string;
        target_id: string;
        reason: string | null;
        created_at: Date;
      }>(
        `
          SELECT id, actor_account_id, action, target_type, target_id, reason, created_at
          FROM audit_logs
          ORDER BY created_at DESC
          LIMIT $1
        `,
        [safeLimit],
      );
      return result.rows.map((row) => ({
        id: row.id,
        actorAccountId: row.actor_account_id,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        reason: row.reason,
        createdAt: new Date(row.created_at),
      }));
    }

    return [...this.memoryLogs].reverse().slice(0, safeLimit);
  }
}
