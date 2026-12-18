import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { OutboxService, type OutboxEvent } from '../events/outbox.service.js';
import { PaymentOrchestrator } from '../payment-processing/payment-orchestrator.js';
import {
  compareSettlement,
  parseSettlementCsv,
  type PaymentSnapshot,
} from './reconciliation.js';

/**
 * Reconciliation module. The API stores an uploaded settlement file and
 * publishes "settlement.received"; the reconciliation worker consumes it,
 * compares the file with PayLink's payments, stores the differences and
 * resolves Unknown payments.
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly orchestrator: PaymentOrchestrator,
  ) {}

  async importFile(input: {
    billerCode: string;
    fileDate: string;
    csv: string;
    sourceName?: string;
    actorAccountId: string;
  }): Promise<{ settlementFileId: string; rowCount: number; status: string }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.fileDate ?? '')) {
      throw new BadRequestException('fileDate must be YYYY-MM-DD');
    }
    let rows;
    try {
      rows = parseSettlementCsv(input.csv ?? '');
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    return this.database.transaction(async (client) => {
      const biller = await client.query<{ id: string }>(
        `SELECT id FROM billers WHERE code = $1`,
        [input.billerCode],
      );
      if (!biller.rows[0])
        throw new NotFoundException(`Unknown biller ${input.billerCode}`);
      const file = await client.query<{ id: string }>(
        `INSERT INTO settlement_files (biller_id, file_date, source_name, row_count)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [
          biller.rows[0].id,
          input.fileDate,
          input.sourceName ?? null,
          rows.length,
        ],
      );
      const fileId = file.rows[0].id;
      for (const r of rows) {
        await client.query(
          `INSERT INTO settlement_file_rows (settlement_file_id, payment_reference, biller_reference, amount_piasters, status_in_file)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            fileId,
            r.paymentReference,
            r.billerReference,
            r.amountPiasters.toString(),
            r.status,
          ],
        );
      }
      await client.query(
        `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
         VALUES ($1, 'SETTLEMENT_FILE_IMPORTED', 'SETTLEMENT_FILE', $2, $3)`,
        [
          input.actorAccountId,
          fileId,
          `${input.billerCode} ${input.fileDate}: ${rows.length} rows`,
        ],
      );
      await this.outbox.publish(
        'reconciliation',
        'settlement.received',
        fileId,
        { settlementFileId: fileId },
        client,
      );
      return {
        settlementFileId: fileId,
        rowCount: rows.length,
        status: 'RECEIVED',
      };
    });
  }

  /** One worker cycle. */
  runOnce(): Promise<number> {
    return this.outbox.consume('reconciliation', async (event: OutboxEvent) => {
      await this.reconcile(String(event.payload.settlementFileId));
    });
  }

  async reconcile(
    settlementFileId: string,
  ): Promise<{ differences: number; resolved: number }> {
    const file = await this.database.query<{
      id: string;
      biller_id: string;
      file_date: string;
      status: string;
    }>(
      `SELECT id, biller_id, to_char(file_date, 'YYYY-MM-DD') AS file_date, status FROM settlement_files WHERE id = $1`,
      [settlementFileId],
    );
    const f = file.rows[0];
    if (!f)
      throw new NotFoundException(
        `Settlement file ${settlementFileId} not found`,
      );
    if (f.status === 'PROCESSED') return { differences: 0, resolved: 0 };

    const rows = await this.database.query<{
      id: string;
      payment_reference: string;
      biller_reference: string | null;
      amount_piasters: string;
      status_in_file: 'PAID' | 'FAILED';
    }>(
      `SELECT id, payment_reference, biller_reference, amount_piasters::text, status_in_file
       FROM settlement_file_rows WHERE settlement_file_id = $1`,
      [f.id],
    );
    const payments = await this.database.query<{
      id: string;
      reference: string;
      state: string;
      amount_piasters: string;
      next_retry_at: Date | null;
    }>(
      `SELECT p.id, p.reference, p.state, p.amount_piasters::text, p.next_retry_at
       FROM payments p JOIN biller_services s ON s.id = p.biller_service_id
       WHERE s.biller_id = $1
         AND p.state <> 'INITIATED'
         AND (
           (p.created_at AT TIME ZONE 'Africa/Cairo')::date = $2::date
           OR (p.state IN ('UNKNOWN', 'SENT_TO_BILLER') AND (p.created_at AT TIME ZONE 'Africa/Cairo')::date <= $2::date)
           OR p.reference = ANY($3)
         )`,
      [f.biller_id, f.file_date, rows.rows.map((r) => r.payment_reference)],
    );
    const snapshots: PaymentSnapshot[] = payments.rows.map((p) => ({
      id: p.id,
      reference: p.reference,
      state: p.state,
      amountPiasters: BigInt(p.amount_piasters),
      retriesExhausted: p.state === 'UNKNOWN' && p.next_retry_at === null,
    }));
    const rowIdByRef = new Map(
      rows.rows.map((r) => [r.payment_reference, r.id]),
    );
    const result = compareSettlement(
      rows.rows.map((r) => ({
        paymentReference: r.payment_reference,
        billerReference: r.biller_reference,
        amountPiasters: BigInt(r.amount_piasters),
        status: r.status_in_file,
      })),
      snapshots,
    );

    let resolved = 0;
    for (const resolution of result.resolutions) {
      try {
        await this.orchestrator.resolveFromReconciliation(
          resolution.reference,
          resolution.status,
          resolution.billerReference,
        );
        resolved += 1;
      } catch (error) {
        this.logger.error(
          `Could not resolve ${resolution.reference}: ${(error as Error).message}`,
        );
      }
    }

    await this.database.transaction(async (client) => {
      for (const d of result.differences) {
        await client.query(
          `INSERT INTO reconciliation_differences
             (settlement_file_id, settlement_file_row_id, payment_id, payment_reference, diff_type, status, details)
           VALUES ($1, $2, $3, $4, $5, 'OPEN', $6)`,
          [
            f.id,
            rowIdByRef.get(d.paymentReference) ?? null,
            d.paymentId,
            d.paymentReference,
            d.type,
            JSON.stringify(d.details),
          ],
        );
      }
      await client.query(
        `UPDATE settlement_files SET status = 'PROCESSED', processed_at = NOW() WHERE id = $1`,
        [f.id],
      );
      await client.query(
        `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason)
         VALUES (NULL, 'RECONCILIATION_COMPLETED', 'SETTLEMENT_FILE', $1, $2)`,
        [
          f.id,
          `${result.differences.length} differences, ${resolved} payments resolved`,
        ],
      );
    });
    return { differences: result.differences.length, resolved };
  }

  async report(settlementFileId: string) {
    const file = await this.database.query(
      `SELECT f.id, b.code AS biller_code, to_char(f.file_date, 'YYYY-MM-DD') AS file_date, f.status,
              f.row_count, f.imported_at, f.processed_at
       FROM settlement_files f JOIN billers b ON b.id = f.biller_id WHERE f.id = $1`,
      [settlementFileId],
    );
    if (!file.rows[0])
      throw new NotFoundException(
        `Settlement file ${settlementFileId} not found`,
      );
    const diffs = await this.database.query(
      `SELECT id, payment_id, payment_reference, diff_type, status, details, created_at
       FROM reconciliation_differences WHERE settlement_file_id = $1 ORDER BY created_at`,
      [settlementFileId],
    );
    return { file: file.rows[0], differences: diffs.rows };
  }

  async listFiles() {
    const result = await this.database.query(
      `SELECT f.id, b.code AS biller_code, to_char(f.file_date, 'YYYY-MM-DD') AS file_date, f.status, f.row_count,
              (SELECT COUNT(*)::int FROM reconciliation_differences d WHERE d.settlement_file_id = f.id) AS differences
       FROM settlement_files f JOIN billers b ON b.id = f.biller_id ORDER BY f.imported_at DESC LIMIT 100`,
    );
    return result.rows;
  }
}
