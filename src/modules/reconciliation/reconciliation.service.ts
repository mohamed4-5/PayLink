import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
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
import { EVENT_BUS_PORT, type EventBusPort } from '../events/event-bus.js';
import { PaymentOrchestrator } from '../payment-processing/payment-orchestrator.js';
import { PaymentModule } from '../payment-processing/payment.module.js';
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

export interface ResolvedUnknownRecord {
  readonly paymentId: string;
  readonly paymentReference: string;
  readonly statusInFile: 'PAID' | 'FAILED';
  readonly resolvedState: PaymentStatus;
}

export interface SettlementPaymentResolver {
  resolveFromReconciliation(input: {
    readonly reference: string;
    readonly statusInFile: 'PAID' | 'FAILED';
    readonly billerReference?: string | null;
  }): Promise<{ readonly state: PaymentStatus }>;
}

export interface ReconciliationReport {
  readonly fileId: string;
  readonly billerCode: string;
  readonly fileDate: string;
  readonly matchedCount: number;
  readonly resolvedUnknowns: readonly ResolvedUnknownRecord[];
  readonly differences: readonly ReconciliationDifferenceRecord[];
}

export interface DailyReconciliationReport {
  readonly fileDate: string;
  readonly billerCode: string | null;
  readonly fileCount: number;
  readonly matchedCount: number;
  readonly resolvedUnknownCount: number;
  readonly countsByType: Record<DifferenceType, number>;
  readonly reports: readonly ReconciliationReport[];
  readonly differences: readonly ReconciliationDifferenceRecord[];
}

@Injectable()
export class ReconciliationService {
  private readonly files = new Map<string, SettlementFileRecord>();
  private readonly reports = new Map<string, ReconciliationReport>();

  constructor(
    @Optional() private readonly database?: DatabaseService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly paymentOrchestrator?: PaymentOrchestrator,
    @Optional() @Inject(EVENT_BUS_PORT) private readonly eventBus?: EventBusPort,
  ) {}

  async importAndReconcile(
    input: {
      readonly billerCode: string;
      readonly fileDate: string;
      readonly rows: readonly SettlementRowInput[];
    },
    internalPayments: readonly InternalPaymentSnapshot[],
    actorAccountId?: string,
    resolverOverride?: SettlementPaymentResolver,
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
    const resolvedUnknowns: ResolvedUnknownRecord[] = [];
    const resolver = resolverOverride ?? this.paymentOrchestrator;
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

      if (internal.state === PaymentStatus.Unknown) {
        if (row.statusInFile === 'PAID' && internal.amountPiasters !== row.amountPiasters) {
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
        const resolved = resolver
          ? await resolver.resolveFromReconciliation({
              reference: internal.reference,
              statusInFile: row.statusInFile,
              billerReference: row.billerReference,
            })
          : {
              state:
                row.statusInFile === 'PAID'
                  ? PaymentStatus.Completed
                  : PaymentStatus.Refunded,
            };
        resolvedUnknowns.push({
          paymentId: internal.id,
          paymentReference: internal.reference,
          statusInFile: row.statusInFile,
          resolvedState: resolved.state,
        });
        matchedCount += 1;
        continue;
      }

      if (
        ((internal.state === PaymentStatus.Failed ||
          internal.state === PaymentStatus.Refunded) &&
          row.statusInFile === 'PAID') ||
        (internal.state === PaymentStatus.Completed &&
          row.statusInFile === 'FAILED')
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
      resolvedUnknowns,
      differences,
    };
    this.reports.set(fileId, report);

    await this.persistReport(file, report);
    await this.audit?.record({
      actorAccountId: actorAccountId ?? null,
      action: 'RECONCILIATION_COMPLETED',
      targetType: 'SETTLEMENT_FILE',
      targetId: fileId,
      reason: `Matched=${matchedCount}, ResolvedUnknown=${resolvedUnknowns.length}, Differences=${differences.length}`,
      createdAt: now,
    });
    await this.eventBus?.publish({
      id: randomUUID(),
      topic: 'reconciliation.completed',
      occurredAt: now.toISOString(),
      payload: {
        fileId,
        billerCode,
        fileDate: input.fileDate,
        matchedCount,
        resolvedUnknownCount: resolvedUnknowns.length,
        differencesCount: differences.length,
      },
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

  getDailyReport(fileDate?: string, billerCode?: string): DailyReconciliationReport {
    const targetDate = fileDate?.trim() || new Date().toISOString().slice(0, 10);
    const normalizedBiller = billerCode?.trim().toUpperCase() || null;
    const matchingReports = [...this.reports.values()].filter(
      (r) =>
        r.fileDate === targetDate &&
        (!normalizedBiller || r.billerCode === normalizedBiller),
    );
    const countsByType: Record<DifferenceType, number> = {
      MISSING: 0,
      EXTRA: 0,
      AMOUNT_MISMATCH: 0,
      FAILED_IN_FILE: 0,
    };
    const allDifferences: ReconciliationDifferenceRecord[] = [];
    let matchedCount = 0;
    let resolvedUnknownCount = 0;
    for (const r of matchingReports) {
      matchedCount += r.matchedCount;
      resolvedUnknownCount += r.resolvedUnknowns.length;
      for (const d of r.differences) {
        countsByType[d.diffType] += 1;
        allDifferences.push(d);
      }
    }
    return {
      fileDate: targetDate,
      billerCode: normalizedBiller,
      fileCount: matchingReports.length,
      matchedCount,
      resolvedUnknownCount,
      countsByType,
      reports: matchingReports,
      differences: allDifferences,
    };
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

  @Get('daily')
  getDailyReport(
    @Query('date') date?: string,
    @Query('billerCode') billerCode?: string,
  ) {
    return this.recon.getDailyReport(date, billerCode);
  }
}

@Module({
  imports: [AccountsModule, PaymentModule],
  controllers: [ReconciliationController],
  providers: [ReconciliationService],
  exports: [ReconciliationService],
})
export class ReconciliationModule {}
