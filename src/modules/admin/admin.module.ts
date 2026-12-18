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
  Patch,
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
import { getStartOfDayInTimezone } from '../../shared/cairo-time.js';
import { ConfigService } from '../../shared/config.service.js';
import { FeeService } from '../fees/fee.service.js';
import { FeesModule } from '../fees/fees.module.js';
import { BillerIntegrationModule } from '../biller-integration/biller-integration.module.js';
import { BillerGatewayService } from '../biller-integration/biller-gateway.service.js';
import { LedgerService } from '../../ledger/ledger.service.js';
import { LedgerModule } from '../../ledger/ledger.module.js';

export interface RefundRequestRecord {
  readonly id: string;
  readonly paymentId: string;
  readonly requestedBy: string;
  decidedBy: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reason: string | null;
  readonly createdAt: Date;
  decidedAt: Date | null;
}

@Injectable()
export class AdminOperationsService {
  private readonly refundRequests = new Map<string, RefundRequestRecord>();

  constructor(
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
    private readonly feeService: FeeService,
    private readonly billerGateway: BillerGatewayService,
    @Optional() private readonly database?: DatabaseService,
    @Optional() private readonly ledgerService?: LedgerService,
  ) {}

  async verifyAccount(accountId: string, actorAccountId: string) {
    if (this.database) {
      const result = await this.database.query(
        `UPDATE accounts SET verification_level = 'VERIFIED' WHERE id = $1 RETURNING id, verification_level`,
        [accountId],
      );
      if (!result.rows[0]) throw new NotFoundException('Account not found.');
    }
    await this.auditService.record({
      actorAccountId,
      action: 'ACCOUNT_VERIFIED',
      targetType: 'ACCOUNT',
      targetId: accountId,
      reason: 'Upgraded verification level to VERIFIED',
    });
    return { id: accountId, verificationLevel: 'VERIFIED' };
  }

  async blockAccount(
    accountId: string,
    actorAccountId: string,
    reason: string,
    durationMinutes?: number,
  ) {
    const blockedUntil =
      durationMinutes && durationMinutes > 0
        ? new Date(Date.now() + durationMinutes * 60_000)
        : null;
    if (this.database) {
      const result = await this.database.query(
        `UPDATE accounts SET status = 'BLOCKED', blocked_until = $2 WHERE id = $1 RETURNING id`,
        [accountId, blockedUntil],
      );
      if (!result.rows[0]) throw new NotFoundException('Account not found.');
    }
    await this.auditService.record({
      actorAccountId,
      action: 'ACCOUNT_BLOCKED',
      targetType: 'ACCOUNT',
      targetId: accountId,
      reason: reason || 'Blocked by support',
    });
    return { id: accountId, status: 'BLOCKED', blockedUntil };
  }

  async unblockAccount(accountId: string, actorAccountId: string, reason: string) {
    if (this.database) {
      const result = await this.database.query(
        `UPDATE accounts SET status = 'ACTIVE', blocked_until = NULL WHERE id = $1 RETURNING id`,
        [accountId],
      );
      if (!result.rows[0]) throw new NotFoundException('Account not found.');
    }
    await this.auditService.record({
      actorAccountId,
      action: 'ACCOUNT_UNBLOCKED',
      targetType: 'ACCOUNT',
      targetId: accountId,
      reason: reason || 'Unblocked by support',
    });
    return { id: accountId, status: 'ACTIVE', blockedUntil: null };
  }

  async getWalletHistory(accountId: string, limit = 50) {
    if (!this.database) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const result = await this.database.query(
      `
        SELECT le.id, le.group_id, le.payment_id, le.entry_type, le.bucket,
               le.amount_piasters::text, le.created_at
        FROM ledger_entries le
        JOIN wallets w ON w.id = le.wallet_id
        WHERE w.account_id = $1 AND w.kind = 'USER'
        ORDER BY le.created_at DESC
        LIMIT $2
      `,
      [accountId, safeLimit],
    );
    return result.rows;
  }

  async inquireWithQuote(input: {
    billerCode: string;
    serviceCode: string;
    billFields: Record<string, unknown>;
    hasAgent?: boolean;
  }) {
    const inquiry = await this.billerGateway.inquire({
      billerCode: input.billerCode,
      serviceCode: input.serviceCode,
      billFields: input.billFields,
    });
    const quote = await this.feeService.quote({
      billerCode: input.billerCode,
      serviceCode: input.serviceCode,
      amountPiasters: inquiry.amountPiasters,
      hasAgent: Boolean(input.hasAgent),
      at: new Date(),
    });
    return {
      billerCode: input.billerCode.toUpperCase(),
      serviceCode: input.serviceCode.toUpperCase(),
      amountPiasters: quote.amountPiasters.toString(),
      feePiasters: quote.feePiasters.toString(),
      totalPiasters: quote.totalPiasters.toString(),
      commissionPiasters: quote.commissionPiasters.toString(),
    };
  }

  async updateConfig(key: string, value: unknown, actorAccountId: string) {
    const updated = await this.configService.set(key, value);
    await this.auditService.record({
      actorAccountId,
      action: 'CONFIG_UPDATED',
      targetType: 'SYSTEM_CONFIG',
      targetId: key,
      reason: `Updated config key ${key}`,
    });
    return updated;
  }

  async getDailyTotals(dateStr?: string) {
    const referenceDate = dateStr ? new Date(`${dateStr}T12:00:00Z`) : new Date();
    const startOfDay = getStartOfDayInTimezone(referenceDate, 'Africa/Cairo');
    const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000);

    if (!this.database) {
      return {
        date: startOfDay.toISOString().slice(0, 10),
        timezone: 'Africa/Cairo',
        completedCount: 0,
        failedCount: 0,
        unknownCount: 0,
        totalVolumePiasters: '0',
        totalFeesPiasters: '0',
        totalCommissionsPiasters: '0',
      };
    }

    const result = await this.database.query<{
      completed_count: string;
      failed_count: string;
      unknown_count: string;
      total_volume: string;
      total_fees: string;
      total_commissions: string;
    }>(
      `
        SELECT
          COUNT(*) FILTER (WHERE state = 'COMPLETED')::text AS completed_count,
          COUNT(*) FILTER (WHERE state IN ('FAILED', 'REFUNDED'))::text AS failed_count,
          COUNT(*) FILTER (WHERE state = 'UNKNOWN')::text AS unknown_count,
          COALESCE(SUM(amount_piasters) FILTER (WHERE state = 'COMPLETED'), 0)::text AS total_volume,
          COALESCE(SUM(fee_piasters) FILTER (WHERE state = 'COMPLETED'), 0)::text AS total_fees,
          COALESCE(SUM(commission_piasters) FILTER (WHERE state = 'COMPLETED'), 0)::text AS total_commissions
        FROM payments
        WHERE created_at >= $1 AND created_at < $2
      `,
      [startOfDay, endOfDay],
    );
    const row = result.rows[0];
    return {
      date: startOfDay.toISOString().slice(0, 10),
      timezone: 'Africa/Cairo',
      completedCount: Number(row?.completed_count ?? 0),
      failedCount: Number(row?.failed_count ?? 0),
      unknownCount: Number(row?.unknown_count ?? 0),
      totalVolumePiasters: row?.total_volume ?? '0',
      totalFeesPiasters: row?.total_fees ?? '0',
      totalCommissionsPiasters: row?.total_commissions ?? '0',
    };
  }

  async createRefundRequest(
    paymentId: string,
    requestedBy: string,
    reason: string,
  ): Promise<RefundRequestRecord> {
    if (!reason?.trim()) {
      throw new BadRequestException('Refund reason is required.');
    }
    const record: RefundRequestRecord = {
      id: randomUUID(),
      paymentId,
      requestedBy,
      decidedBy: null,
      status: 'PENDING',
      reason: reason.trim(),
      createdAt: new Date(),
      decidedAt: null,
    };
    this.refundRequests.set(record.id, record);
    if (this.database) {
      await this.database.query(
        `
          INSERT INTO refund_requests (id, payment_id, requested_by, status, reason, created_at)
          VALUES ($1, $2, $3, 'PENDING', $4, $5)
        `,
        [record.id, record.paymentId, record.requestedBy, record.reason, record.createdAt],
      );
    }
    await this.auditService.record({
      actorAccountId: requestedBy,
      action: 'REFUND_REQUEST_CREATED',
      targetType: 'REFUND_REQUEST',
      targetId: record.id,
      reason: record.reason ?? undefined,
    });
    return record;
  }

  async decideRefundRequest(
    requestId: string,
    decision: 'APPROVED' | 'REJECTED',
    decidedBy: string,
    reason?: string,
  ): Promise<RefundRequestRecord> {
    const req = this.refundRequests.get(requestId);
    if (!req) {
      throw new NotFoundException(`Refund request not found: ${requestId}`);
    }
    if (req.status !== 'PENDING') {
      throw new BadRequestException(`Refund request is already ${req.status}`);
    }
    req.status = decision;
    req.decidedBy = decidedBy;
    req.decidedAt = new Date();
    if (reason) req.reason = reason;

    if (decision === 'APPROVED' && this.database && this.ledgerService) {
      // Note: Payment state stays COMPLETED per FR-27 / 05-state-payment.puml.
      await this.database.query(
        `UPDATE refund_requests SET status = 'APPROVED', decided_by = $2, decided_at = $3 WHERE id = $1`,
        [requestId, decidedBy, req.decidedAt],
      );
    }

    await this.auditService.record({
      actorAccountId: decidedBy,
      action: `REFUND_REQUEST_${decision}`,
      targetType: 'REFUND_REQUEST',
      targetId: requestId,
      reason: reason ?? `Refund request ${decision.toLowerCase()}`,
    });
    return req;
  }
}

interface AuthenticatedRequest extends Request {
  user: AuthUser;
}

@Controller()
export class AdminController {
  constructor(
    @Inject(AdminOperationsService)
    private readonly ops: AdminOperationsService,
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
  ) {}

  @Post('bill-inquiry')
  inquire(
    @Body()
    body: {
      billerCode: string;
      serviceCode: string;
      billFields: Record<string, unknown>;
      hasAgent?: boolean;
    },
  ) {
    return this.ops.inquireWithQuote(body);
  }

  @Get('wallets/me/history')
  @UseGuards(JwtAuthGuard)
  walletHistory(
    @Req() req: AuthenticatedRequest,
    @Query('limit') limit?: string,
  ) {
    return this.ops.getWalletHistory(req.user.sub, limit ? Number(limit) : 50);
  }

  @Patch('accounts/:id/verify')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  verifyAccount(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.ops.verifyAccount(id, req.user.sub);
  }

  @Post('accounts/:id/block')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('SUPPORT', 'ADMIN')
  blockAccount(
    @Param('id') id: string,
    @Body() body: { reason: string; durationMinutes?: number },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ops.blockAccount(
      id,
      req.user.sub,
      body.reason,
      body.durationMinutes,
    );
  }

  @Post('accounts/:id/unblock')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('SUPPORT', 'ADMIN')
  unblockAccount(
    @Param('id') id: string,
    @Body() body: { reason: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ops.unblockAccount(id, req.user.sub, body.reason);
  }

  @Post('payments/:id/refund-requests')
  @UseGuards(JwtAuthGuard)
  createRefundRequest(
    @Param('id') paymentId: string,
    @Body() body: { reason: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ops.createRefundRequest(paymentId, req.user.sub, body.reason);
  }

  @Post('refund-requests/:id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('SUPPORT', 'ADMIN')
  approveRefund(
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ops.decideRefundRequest(id, 'APPROVED', req.user.sub, body.reason);
  }

  @Post('refund-requests/:id/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('SUPPORT', 'ADMIN')
  rejectRefund(
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ops.decideRefundRequest(id, 'REJECTED', req.user.sub, body.reason);
  }

  @Get('admin/configs')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  listConfigs() {
    return this.configService.listAll();
  }

  @Patch('admin/configs/:key')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  updateConfig(
    @Param('key') key: string,
    @Body() body: { value: unknown },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ops.updateConfig(key, body.value, req.user.sub);
  }

  @Get('admin/audit-logs')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'FINANCE')
  listAuditLogs(@Query('limit') limit?: string) {
    return this.auditService.list(limit ? Number(limit) : 100);
  }

  @Get('admin/reports/daily-totals')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'FINANCE')
  dailyTotals(@Query('date') date?: string) {
    return this.ops.getDailyTotals(date);
  }
}

@Module({
  imports: [AccountsModule, FeesModule, BillerIntegrationModule, LedgerModule],
  controllers: [AdminController],
  providers: [AdminOperationsService],
  exports: [AdminOperationsService],
})
export class AdminModule {}
