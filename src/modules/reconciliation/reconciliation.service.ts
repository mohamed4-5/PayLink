import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Optional,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { AccountsModule } from '../../accounts/accounts.module.js';
import { JwtAuthGuard } from '../../accounts/jwt-auth.guard.js';
import { Roles } from '../../accounts/roles.decorator.js';
import { RolesGuard } from '../../accounts/roles.guard.js';
import type { AuthUser } from '../../accounts/accounts.types.js';
import { DatabaseService } from '../../database/database.service.js';
import { AuditService } from '../../shared/audit.service.js';
import { PaymentStatus } from '../payment-processing/payment-state-machine.js';

export type DifferenceType =
  | 'MISSING'
  | 'EXTRA'
  | 'AMOUNT_MISMATCH'
  | 'FAILED_IN_FILE';

export interface SettlementRowInput {
  readonly paymentReference: string;
  readonly billerReference?: string | null;
  readonly amountPiasters: string;
  readonly statusInFile: 'PAID' | 'FAILED';
}

export interface SettlementFileRecord {
  readonly id: string;
  readonly billerCode: string;
  readonly fileDate: string;
  readonly importedAt: Date;
  readonly rows: readonly SettlementRowRecord[];
}

export interface SettlementRowRecord {
  readonly id: string;
  readonly paymentReference: string;
  readonly billerReference: string | null;
  readonly amountPiasters: bigint;
  readonly statusInFile: 'PAID' | 'FAILED';
}

export interface ReconciliationDifferenceRecord {
  readonly id: string;
  readonly settlementFileId: string;
  readonly settlementFileRowId: string | null;
  readonly paymentId: string | null;
  readonly paymentReference: string | null;
  readonly diffType: DifferenceType;
  readonly status: 'OPEN' | 'REVIEWED';
  readonly createdAt: Date;
}

export interface InternalPaymentSnapshot {
  readonly id: string;
  readonly reference: string;
  readonly billerCode: string;
  readonly amountPiasters: bigint;
  readonly state: PaymentStatus;
}

export interface ReconciliationReport {
  readonly fileId: string;
  readonly billerCode: string;
  readonly fileDate: string;
  readonly matchedCount: number;
  readonly differences: readonly ReconciliationDifferenceRecord[];
}

@Injectable()
export class ReconciliationService {
  private readonly files = new Map<string, SettlementFileRecord>();
  private readonly reports = new Map<string, ReconciliationReport>();

  constructor(
    @Optional() private readonly database?: DatabaseService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  async importAndReconcile(
    input: {
      readonly billerCode: string;
      readonly fileDate: string;
      readonly rows: readonly SettlementRowInput[];
    },
    internalPayments: readonly InternalPaymentSnapshot[],
    actorAccountId?: string,
  ): Promise<ReconciliationReport> {
    const billerCode = input.billerCode?.trim().toUpperCase();
    if (!billerCode || !input.fileDate || !Array.isArray(input.rows)) {
      throw new BadRequestException('billerCode, fileDate, and rows are required.');
    }

    const now = new Date();
    const fileId = randomUUID();
    const rows: SettlementRowRecord[] = input.rows.map((r) => {
      if (!/^\d+$/.test(String(r.amountPiasters))) {
        throw new BadRequestException(
          `Invalid amountPiasters in settlement row for ${r.paymentReference}`,
        );
      }
      return {
        id: randomUUID(),
        paymentReference: r.paymentReference.trim(),
        billerReference: r.billerReference ?? null,
        amountPiasters: BigInt(r.amountPiasters),
        statusInFile: r.statusInFile,
      };
    });

    const file: SettlementFileRecord = {
      id: fileId,
      billerCode,
      fileDate: input.fileDate,
      importedAt: now,
      rows,
    };
    this.files.set(fileId, file);

    const byRef = new Map<string, InternalPaymentSnapshot>();
    for (const p of internalPayments) {
      if (p.billerCode.toUpperCase() === billerCode) {
        byRef.set(p.reference, p);
      }
    }

    const seenRefs = new Set<string>();
    const differences: ReconciliationDifferenceRecord[] = [];
    let matchedCount = 0;

    for (const row of rows) {
      seenRefs.add(row.paymentReference);
      const internal = byRef.get(row.paymentReference);

      if (!internal) {
        differences.push({
          id: randomUUID(),
          settlementFileId: fileId,
          settlementFileRowId: row.id,
          paymentId: null,
          paymentReference: row.paymentReference,
          diffType: 'EXTRA',
          status: 'OPEN',
          createdAt: now,
        });
        continue;
      }

      if (
        internal.state === PaymentStatus.Failed ||
        internal.state === PaymentStatus.Refunded
      ) {
        differences.push({
          id: randomUUID(),
          settlementFileId: fileId,
          settlementFileRowId: row.id,
          paymentId: internal.id,
          paymentReference: internal.reference,
          diffType: 'FAILED_IN_FILE',
          status: 'OPEN',
          createdAt: now,
        });
        continue;
      }

      if (internal.amountPiasters !== row.amountPiasters) {
        differences.push({
          id: randomUUID(),
          settlementFileId: fileId,
          settlementFileRowId: row.id,
          paymentId: internal.id,
          paymentReference: internal.reference,
          diffType: 'AMOUNT_MISMATCH',
          status: 'OPEN',
          createdAt: now,
        });
        continue;
      }

      matchedCount += 1;
    }

    // Completed internal payments missing from the biller's settlement file
    for (const internal of byRef.values()) {
      if (
        internal.state === PaymentStatus.Completed &&
        !seenRefs.has(internal.reference)
      ) {
        differences.push({
          id: randomUUID(),
          settlementFileId: fileId,
          settlementFileRowId: null,
          paymentId: internal.id,
          paymentReference: internal.reference,
          diffType: 'MISSING',
          status: 'OPEN',
          createdAt: now,
        });
      }
    }

    const report: ReconciliationReport = {
      fileId,
      billerCode,
      fileDate: input.fileDate,
      matchedCount,
      differences,
    };
    this.reports.set(fileId, report);

    await this.persistReport(file, report);
    await this.audit?.record({
      actorAccountId: actorAccountId ?? null,
      action: 'RECONCILIATION_COMPLETED',
      targetType: 'SETTLEMENT_FILE',
      targetId: fileId,
      reason: `Matched=${matchedCount}, Differences=${differences.length}`,
      createdAt: now,
    });

    return report;
  }

  getReport(fileId: string): ReconciliationReport {
    const report = this.reports.get(fileId);
    if (!report) {
      throw new NotFoundException(`Reconciliation report not found: ${fileId}`);
    }
    return report;
  }

  async loadInternalPaymentsFromDb(
    billerCode: string,
  ): Promise<InternalPaymentSnapshot[]> {
    if (!this.database) return [];
    const result = await this.database.query<{
      id: string;
      reference: string;
      biller_code: string;
      amount_piasters: string;
      state: PaymentStatus;
    }>(
      `
        SELECT p.id, p.reference, b.code AS biller_code, p.amount_piasters::text, p.state
        FROM payments p
        JOIN biller_services bs ON bs.id = p.biller_service_id
        JOIN billers b ON b.id = bs.biller_id
        WHERE b.code = $1
      `,
      [billerCode.trim().toUpperCase()],
    );
    return result.rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      billerCode: r.biller_code,
      amountPiasters: BigInt(r.amount_piasters),
      state: r.state,
    }));
  }

  private async persistReport(
    file: SettlementFileRecord,
    report: ReconciliationReport,
  ): Promise<void> {
    if (!this.database) return;
    try {
      const billerRes = await this.database.query<{ id: string }>(
        `SELECT id FROM billers WHERE code = $1 LIMIT 1`,
        [file.billerCode],
      );
      const billerId = billerRes.rows[0]?.id;
      if (!billerId) return;

      await this.database.transaction(async (client) => {
        await client.query(
          `INSERT INTO settlement_files (id, biller_id, file_date, imported_at) VALUES ($1, $2, $3, $4)`,
          [file.id, billerId, file.fileDate, file.importedAt],
        );
        for (const row of file.rows) {
          await client.query(
            `
              INSERT INTO settlement_file_rows (id, settlement_file_id, payment_reference, biller_reference, amount_piasters, status_in_file)
              VALUES ($1, $2, $3, $4, $5, $6)
            `,
            [
              row.id,
              file.id,
              row.paymentReference,
              row.billerReference,
              row.amountPiasters.toString(),
              row.statusInFile,
            ],
          );
        }
        for (const diff of report.differences) {
          await client.query(
            `
              INSERT INTO reconciliation_differences (id, settlement_file_id, settlement_file_row_id, payment_id, diff_type, status, created_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7)
            `,
            [
              diff.id,
              diff.settlementFileId,
              diff.settlementFileRowId,
              diff.paymentId,
              diff.diffType,
              diff.status,
              diff.createdAt,
            ],
          );
        }
      });
    } catch {
      // Allow in-memory report inspection if DB isn't reachable
    }
  }
}

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

@Controller('reconciliation')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('FINANCE', 'ADMIN')
export class ReconciliationController {
  constructor(private readonly recon: ReconciliationService) {}

  @Post('import')
  async importFile(
    @Body()
    body: {
      billerCode: string;
      fileDate: string;
      rows: SettlementRowInput[];
    },
    @Req() req: AuthenticatedRequest,
  ) {
    const internalPayments = await this.recon.loadInternalPaymentsFromDb(
      body.billerCode,
    );
    return this.recon.importAndReconcile(body, internalPayments, req.user?.sub);
  }

  @Get('reports/:fileId')
  getReport(@Param('fileId') fileId: string) {
    return this.recon.getReport(fileId);
  }
}

@Module({
  imports: [AccountsModule],
  controllers: [ReconciliationController],
  providers: [ReconciliationService],
  exports: [ReconciliationService],
})
export class ReconciliationModule {}
