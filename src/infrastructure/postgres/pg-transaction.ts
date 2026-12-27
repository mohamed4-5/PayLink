import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { DatabaseService } from '../../database/database.service.js';
import type {
  TransactionContext,
  TransactionOptions,
  TransactionPort,
} from '../../modules/payment-processing/ports.js';

/** Transaction context that carries the open PostgreSQL connection. */
export interface PgTransactionContext extends TransactionContext {
  readonly client: PoolClient;
}

export function isPgTx(
  tx: TransactionContext | undefined,
): tx is PgTransactionContext {
  return Boolean(tx && 'client' in tx);
}

/** Small helper so adapters can run a query inside or outside a transaction. */
export class PgExecutor {
  constructor(private readonly database: DatabaseService) {}

  query<T extends QueryResultRow = QueryResultRow>(
    tx: TransactionContext | undefined,
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>> {
    if (isPgTx(tx)) {
      return tx.client.query<T>(text, values);
    }
    return this.database.query<T>(text, values);
  }
}

/**
 * TransactionPort on PostgreSQL. Locks are transaction-scoped advisory locks,
 * always taken account first, then payment reference (the order required by the
 * port contract), so two flows can never deadlock AB-BA.
 */
@Injectable()
export class PgTransactionPort implements TransactionPort {
  constructor(private readonly database: DatabaseService) {}

  async runInTransaction<T>(
    options: TransactionOptions,
    work: (tx: TransactionContext) => Promise<T>,
  ): Promise<T> {
    return this.database.transaction(async (client) => {
      if (options.accountLockId) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `account:${options.accountLockId}`,
        ]);
      }
      if (options.referenceLockId) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `reference:${options.referenceLockId}`,
        ]);
      }
      const context: PgTransactionContext = { txId: randomUUID(), client };
      return work(context);
    });
  }
}
