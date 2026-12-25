import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../accounts/jwt-auth.guard.js';
import { Roles } from '../../accounts/roles.decorator.js';
import { RolesGuard } from '../../accounts/roles.guard.js';
import type { AuthUser } from '../../accounts/accounts.types.js';
import { DatabaseService } from '../../database/database.service.js';
import { piastersToEgp } from '../../shared/money.js';
import {
  BillerCatalogService,
  type ServiceInput,
} from '../biller-catalog/biller-catalog.service.js';
import { ConfigService } from '../config/config.service.js';
import { FeePolicy, type FeeRulesConfig } from '../fees/fee-policy.js';
import { limitsFromConfig, type LimitsConfig } from '../fraud/fraud.service.js';
import { PaymentQueriesService } from '../payments-api/payment-queries.service.js';
import { RefundsService } from '../payments-api/refunds.service.js';
import { ReconciliationService } from '../reconciliation/reconciliation.service.js';
import { AdminService } from './admin.service.js';

interface AuthedRequest extends Request {
  user: AuthUser;
}

/** Public biller catalog (FR-7). */
@Controller('billers')
export class BillersController {
  constructor(private readonly catalog: BillerCatalogService) {}

  @Get()
  list() {
    return this.catalog.listActive();
  }

  @Get(':code')
  async get(@Param('code') code: string) {
    const biller = await this.catalog.get(code);
    if (!biller.active) throw new BadRequestException('biller unavailable');
    return biller;
  }
}

/** Admin endpoints: billers (FR-6), accounts (FR-2), configuration (FR-24), reports (FR-28), audit (FR-25). */
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
export class AdminController {
  constructor(
    private readonly catalog: BillerCatalogService,
    private readonly admin: AdminService,
    private readonly config: ConfigService,
    private readonly queries: PaymentQueriesService,
    private readonly database: DatabaseService,
  ) {}

  @Get('billers')
  listBillers() {
    return this.catalog.list(false);
  }

  @Post('billers')
  createBiller(@Req() req: AuthedRequest, @Body() body: any) {
    return this.catalog.createBiller(body, req.user.sub);
  }

  @Patch('billers/:code')
  updateBiller(
    @Req() req: AuthedRequest,
    @Param('code') code: string,
    @Body() body: { name?: string; active?: boolean },
  ) {
    return this.catalog.updateBiller(code, body, req.user.sub);
  }

  @Post('billers/:code/services')
  addService(
    @Req() req: AuthedRequest,
    @Param('code') code: string,
    @Body() body: ServiceInput,
  ) {
    return this.catalog.addService(code, body, req.user.sub);
  }

  @Patch('billers/:code/services/:service')
  updateService(
    @Req() req: AuthedRequest,
    @Param('code') code: string,
    @Param('service') service: string,
    @Body() body: Partial<ServiceInput>,
  ) {
    return this.catalog.updateService(code, service, body, req.user.sub);
  }

  /** NetCo daily batch: payments waiting to be sent in the CSV file. */
  @Get('billers/NET_CO/batch-file')
  @Header('content-type', 'text/csv')
  async netCoBatch() {
    const result = await this.database.query<{
      reference: string;
      bill_fields: Record<string, string>;
      amount_piasters: string;
    }>(
      `SELECT p.reference, p.bill_fields, p.amount_piasters::text FROM payments p
       JOIN biller_services s ON s.id = p.biller_service_id JOIN billers b ON b.id = s.biller_id
       WHERE b.code = 'NET_CO' AND p.state = 'UNKNOWN' ORDER BY p.created_at`,
    );
    const lines = result.rows.map(
      (r) =>
        `${r.reference},${r.bill_fields.subscriberId ?? ''},${piastersToEgp(BigInt(r.amount_piasters))}`,
    );
    return (
      ['payment_reference,subscriber_id,amount_egp', ...lines].join('\n') + '\n'
    );
  }

  @Post('accounts')
  createAccount(@Req() req: AuthedRequest, @Body() body: any) {
    return this.admin.createAccount(body, req.user.sub);
  }

  @Post('accounts/:id/verify')
  @HttpCode(200)
  verify(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.admin.verify(id, req.user.sub);
  }

  @Get('config')
  listConfig() {
    return this.config.list();
  }

  @Put('config/:key')
  async setConfig(
    @Req() req: AuthedRequest,
    @Param('key') key: string,
    @Body() body: unknown,
  ) {
    const validators: Record<string, (v: unknown) => void> = {
      fee_rules: (v) => void FeePolicy.fromConfig(v as FeeRulesConfig),
      limits: (v) => void limitsFromConfig(v as LimitsConfig),
      notification_retry: (v) => {
        const c = v as { maxRetries?: unknown; delaysMs?: unknown };
        if (!Number.isInteger(c?.maxRetries) || !Array.isArray(c?.delaysMs)) {
          throw new Error('needs maxRetries (integer) and delaysMs (array)');
        }
      },
    };
    await this.config.set(
      key,
      body,
      req.user.sub,
      validators[key] ?? (() => undefined),
    );
    return { key, value: await this.config.get(key) };
  }

  @Get('reports/daily-totals')
  dailyTotals(@Query('date') date?: string) {
    const day = date ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
      throw new BadRequestException('date must be YYYY-MM-DD');
    return this.queries.dailyTotals(day);
  }

  @Get('audit-logs')
  @Roles('ADMIN', 'FINANCE')
  auditLogs(@Query('limit') limit?: string, @Query('action') action?: string) {
    return this.admin.auditLog(Number(limit ?? 100), action);
  }
}

/** Support endpoints (FR-20, FR-21, FR-27). */
@Controller('support')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('SUPPORT', 'ADMIN')
export class SupportController {
  constructor(
    private readonly admin: AdminService,
    private readonly queries: PaymentQueriesService,
    private readonly refunds: RefundsService,
  ) {}

  @Get('payments/:reference')
  payment(@Param('reference') reference: string) {
    return this.queries.supportView(reference);
  }

  @Post('accounts/:id/block')
  @HttpCode(200)
  block(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { reason?: string },
  ) {
    return this.admin.block(id, req.user.sub, body?.reason ?? '');
  }

  @Post('accounts/:id/unblock')
  @HttpCode(200)
  unblock(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { reason?: string },
  ) {
    return this.admin.unblock(id, req.user.sub, body?.reason ?? '');
  }

  @Get('refund-requests')
  pendingRefunds() {
    return this.refunds.listPending();
  }

  @Post('refund-requests/:id/approve')
  @HttpCode(200)
  approve(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { note?: string },
  ) {
    return this.refunds.decide(id, true, req.user.sub, body?.note);
  }

  @Post('refund-requests/:id/reject')
  @HttpCode(200)
  reject(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { note?: string },
  ) {
    return this.refunds.decide(id, false, req.user.sub, body?.note);
  }
}

/** Reconciliation (FR-26): upload settlement files and read the difference report. */
@Controller('reconciliation')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('FINANCE', 'ADMIN')
export class ReconciliationController {
  constructor(private readonly reconciliation: ReconciliationService) {}

  @Post('settlement-files')
  @HttpCode(202)
  upload(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      billerCode: string;
      fileDate: string;
      csv: string;
      sourceName?: string;
    },
  ) {
    return this.reconciliation.importFile({
      ...body,
      actorAccountId: req.user.sub,
    });
  }

  @Get('settlement-files')
  list() {
    return this.reconciliation.listFiles();
  }

  @Get('settlement-files/:id/report')
  report(@Param('id') id: string) {
    return this.reconciliation.report(id);
  }

  /** Runs reconciliation now instead of waiting for the worker. */
  @Post('settlement-files/:id/run')
  @HttpCode(200)
  run(@Param('id') id: string) {
    return this.reconciliation.reconcile(id);
  }
}
