import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../accounts/jwt-auth.guard.js';
import { RolesGuard } from '../../accounts/roles.guard.js';
import { Roles } from '../../accounts/roles.decorator.js';
import type { AuthUser } from '../../accounts/accounts.types.js';
import { DatabaseService } from '../../database/database.service.js';
import { AuditService } from '../../shared/audit.service.js';
import type {
  BillerCatalogPort,
  BillerServiceCatalogEntry,
} from '../payment-processing/ports.js';

export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  readonly type: 'string' | 'number';
  readonly required: boolean;
  readonly pattern?: string;
}

export interface BillerRecord {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly protocol: string;
  readonly active: boolean;
}

export interface BillerServiceRecord {
  readonly id: string;
  readonly billerId: string;
  readonly billerCode: string;
  readonly code: string;
  readonly category: 'ELECTRICITY' | 'WATER' | 'TOPUP' | 'INTERNET';
  readonly minAmountPiasters: string;
  readonly maxAmountPiasters: string;
  readonly requireExactAmount: boolean;
  readonly inputFields: FieldSpec[];
  readonly active: boolean;
}

export interface BillerWithServices extends BillerRecord {
  readonly services: BillerServiceRecord[];
}

export const DEFAULT_BILLERS: readonly BillerWithServices[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    code: 'ELECTROCO',
    name: 'ElectroCo Electricity',
    protocol: 'REST_JSON',
    active: true,
    services: [
      {
        id: '00000000-0000-4000-8000-000000000101',
        billerId: '00000000-0000-4000-8000-000000000001',
        billerCode: 'ELECTROCO',
        code: 'ELECTRICITY',
        category: 'ELECTRICITY',
        minAmountPiasters: '500',
        maxAmountPiasters: '1000000',
        requireExactAmount: false,
        inputFields: [
          {
            name: 'meterNumber',
            label: 'Meter Number',
            type: 'string',
            required: true,
            pattern: '^[0-9]{6,14}$',
          },
        ],
        active: true,
      },
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    code: 'AQUACO',
    name: 'AquaCo Water',
    protocol: 'SOAP_XML',
    active: true,
    services: [
      {
        id: '00000000-0000-4000-8000-000000000102',
        billerId: '00000000-0000-4000-8000-000000000002',
        billerCode: 'AQUACO',
        code: 'WATER',
        category: 'WATER',
        minAmountPiasters: '500',
        maxAmountPiasters: '1000000',
        requireExactAmount: true,
        inputFields: [
          {
            name: 'accountNumber',
            label: 'Water Account Number',
            type: 'string',
            required: true,
            pattern: '^[A-Z0-9-]{5,20}$',
          },
        ],
        active: true,
      },
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    code: 'TOPUPNET',
    name: 'TopUpNet Mobile',
    protocol: 'REST_JSON_ASYNC',
    active: true,
    services: [
      {
        id: '00000000-0000-4000-8000-000000000103',
        billerId: '00000000-0000-4000-8000-000000000003',
        billerCode: 'TOPUPNET',
        code: 'MOBILE_TOPUP',
        category: 'TOPUP',
        minAmountPiasters: '500',
        maxAmountPiasters: '1000000',
        requireExactAmount: false,
        inputFields: [
          {
            name: 'phoneNumber',
            label: 'Mobile Number',
            type: 'string',
            required: true,
            pattern: '^01[0125][0-9]{8}$',
          },
        ],
        active: true,
      },
    ],
  },
];

@Injectable()
export class BillerCatalogService implements BillerCatalogPort {
  private readonly billers = new Map<string, BillerRecord>();
  private readonly services = new Map<string, BillerServiceRecord>();

  constructor(
    @Optional() private readonly database?: DatabaseService,
    @Optional() @Inject(AuditService) private readonly audit?: AuditService,
  ) {
    for (const biller of DEFAULT_BILLERS) {
      const { services, ...billerOnly } = biller;
      this.billers.set(biller.code.toUpperCase(), billerOnly);
      for (const svc of services) {
        this.services.set(this.svcKey(biller.code, svc.code), svc);
      }
    }
  }

  private svcKey(billerCode: string, serviceCode: string): string {
    return `${billerCode.trim().toUpperCase()}::${serviceCode.trim().toUpperCase()}`;
  }

  async listBillers(includeInactive = false): Promise<BillerWithServices[]> {
    if (this.database) {
      try {
        const billerRows = await this.database.query<{
          id: string;
          code: string;
          name: string;
          protocol: string;
          active: boolean;
        }>(
          `SELECT id, code, name, protocol, active FROM billers ${includeInactive ? '' : 'WHERE active = TRUE'} ORDER BY code ASC`,
        );
        const serviceRows = await this.database.query<{
          id: string;
          biller_id: string;
          biller_code: string;
          code: string;
          category: 'ELECTRICITY' | 'WATER' | 'TOPUP' | 'INTERNET';
          min_amount_piasters: string;
          max_amount_piasters: string;
          require_exact_amount: boolean;
          input_fields: FieldSpec[];
          active: boolean;
        }>(
          `
            SELECT bs.id, bs.biller_id, b.code AS biller_code, bs.code, bs.category,
                   bs.min_amount_piasters::text, bs.max_amount_piasters::text,
                   bs.require_exact_amount, bs.input_fields, bs.active
            FROM biller_services bs
            JOIN billers b ON b.id = bs.biller_id
            ${includeInactive ? '' : 'WHERE bs.active = TRUE AND b.active = TRUE'}
            ORDER BY b.code ASC, bs.code ASC
          `,
        );
        const map = new Map<string, BillerWithServices>();
        for (const b of billerRows.rows) {
          map.set(b.id, { ...b, services: [] });
        }
        for (const s of serviceRows.rows) {
          const parent = map.get(s.biller_id);
          if (parent) {
            parent.services.push({
              id: s.id,
              billerId: s.biller_id,
              billerCode: s.biller_code,
              code: s.code,
              category: s.category,
              minAmountPiasters: s.min_amount_piasters,
              maxAmountPiasters: s.max_amount_piasters,
              requireExactAmount: s.require_exact_amount,
              inputFields: Array.isArray(s.input_fields) ? s.input_fields : [],
              active: s.active,
            });
          }
        }
        return [...map.values()];
      } catch {
        // Fallback to in-memory seed
      }
    }

    return [...this.billers.values()]
      .filter((b) => includeInactive || b.active)
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((b) => ({
        ...b,
        services: [...this.services.values()].filter(
          (s) => s.billerCode === b.code && (includeInactive || s.active),
        ),
      }));
  }

  async findService(
    billerCode: string,
    serviceCode: string,
  ): Promise<BillerServiceCatalogEntry | null> {
    const billers = await this.listBillers(true);
    const biller = billers.find(
      (b) => b.code.toUpperCase() === billerCode.trim().toUpperCase(),
    );
    if (!biller) return null;
    const svc = biller.services.find(
      (s) => s.code.toUpperCase() === serviceCode.trim().toUpperCase(),
    );
    if (!svc) return null;
    return {
      billerCode: biller.code,
      serviceCode: svc.code,
      isActive: biller.active && svc.active,
      requireExactAmount: svc.requireExactAmount,
    };
  }

  async addBiller(
    input: { code: string; name: string; protocol: string; active?: boolean },
    actorAccountId?: string,
  ): Promise<BillerRecord> {
    const code = input.code?.trim().toUpperCase();
    const name = input.name?.trim();
    const protocol = input.protocol?.trim().toUpperCase();
    if (!code || !name || !protocol) {
      throw new BadRequestException('code, name, and protocol are required.');
    }
    const active = input.active ?? true;
    const record: BillerRecord = { id: randomUUID(), code, name, protocol, active };

    if (this.database) {
      await this.database.query(
        `INSERT INTO billers (id, code, name, protocol, active) VALUES ($1, $2, $3, $4, $5)`,
        [record.id, record.code, record.name, record.protocol, record.active],
      );
    } else {
      this.billers.set(record.code, record);
    }

    await this.audit?.record({
      actorAccountId: actorAccountId ?? null,
      action: 'BILLER_CREATED',
      targetType: 'BILLER',
      targetId: record.code,
      reason: `Added biller ${record.name}`,
    });

    return record;
  }

  async updateBiller(
    billerCode: string,
    patch: { name?: string; protocol?: string; active?: boolean },
    actorAccountId?: string,
  ): Promise<BillerRecord> {
    const code = billerCode.trim().toUpperCase();
    if (this.database) {
      const existing = await this.database.query<BillerRecord>(
        `SELECT id, code, name, protocol, active FROM billers WHERE code = $1 LIMIT 1`,
        [code],
      );
      if (!existing.rows[0]) {
        throw new NotFoundException(`Biller not found: ${code}`);
      }
      const next: BillerRecord = {
        ...existing.rows[0],
        name: patch.name?.trim() ?? existing.rows[0].name,
        protocol: patch.protocol?.trim().toUpperCase() ?? existing.rows[0].protocol,
        active: patch.active ?? existing.rows[0].active,
      };
      await this.database.query(
        `UPDATE billers SET name = $2, protocol = $3, active = $4 WHERE code = $1`,
        [code, next.name, next.protocol, next.active],
      );
      await this.audit?.record({
        actorAccountId: actorAccountId ?? null,
        action: 'BILLER_UPDATED',
        targetType: 'BILLER',
        targetId: code,
        reason: `Updated biller active=${String(next.active)}`,
      });
      return next;
    }

    const existing = this.billers.get(code);
    if (!existing) {
      throw new NotFoundException(`Biller not found: ${code}`);
    }
    const next: BillerRecord = {
      ...existing,
      name: patch.name?.trim() ?? existing.name,
      protocol: patch.protocol?.trim().toUpperCase() ?? existing.protocol,
      active: patch.active ?? existing.active,
    };
    this.billers.set(code, next);
    await this.audit?.record({
      actorAccountId: actorAccountId ?? null,
      action: 'BILLER_UPDATED',
      targetType: 'BILLER',
      targetId: code,
      reason: `Updated biller active=${String(next.active)}`,
    });
    return next;
  }

  async addService(
    billerCode: string,
    input: {
      code: string;
      category: 'ELECTRICITY' | 'WATER' | 'TOPUP' | 'INTERNET';
      minAmountPiasters: string;
      maxAmountPiasters: string;
      requireExactAmount?: boolean;
      inputFields?: FieldSpec[];
      active?: boolean;
    },
    actorAccountId?: string,
  ): Promise<BillerServiceRecord> {
    const codeUpper = billerCode.trim().toUpperCase();
    const svcCode = input.code?.trim().toUpperCase();
    if (!svcCode || !input.category) {
      throw new BadRequestException('Service code and category are required.');
    }
    const billers = await this.listBillers(true);
    const biller = billers.find((b) => b.code === codeUpper);
    if (!biller) {
      throw new NotFoundException(`Biller not found: ${codeUpper}`);
    }

    const record: BillerServiceRecord = {
      id: randomUUID(),
      billerId: biller.id,
      billerCode: biller.code,
      code: svcCode,
      category: input.category,
      minAmountPiasters: input.minAmountPiasters,
      maxAmountPiasters: input.maxAmountPiasters,
      requireExactAmount: input.requireExactAmount ?? false,
      inputFields: input.inputFields ?? [],
      active: input.active ?? true,
    };

    if (this.database) {
      await this.database.query(
        `
          INSERT INTO biller_services (
            id, biller_id, code, category, min_amount_piasters, max_amount_piasters,
            require_exact_amount, input_fields, active
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
        `,
        [
          record.id,
          record.billerId,
          record.code,
          record.category,
          record.minAmountPiasters,
          record.maxAmountPiasters,
          record.requireExactAmount,
          JSON.stringify(record.inputFields),
          record.active,
        ],
      );
    } else {
      this.services.set(this.svcKey(biller.code, record.code), record);
    }

    await this.audit?.record({
      actorAccountId: actorAccountId ?? null,
      action: 'BILLER_SERVICE_CREATED',
      targetType: 'BILLER_SERVICE',
      targetId: `${biller.code}:${record.code}`,
      reason: `Added service ${record.code}`,
    });
    return record;
  }

  async updateService(
    billerCode: string,
    serviceCode: string,
    patch: { active?: boolean; requireExactAmount?: boolean },
    actorAccountId?: string,
  ): Promise<BillerServiceRecord> {
    const key = this.svcKey(billerCode, serviceCode);
    const existing = this.services.get(key);
    if (!this.database && !existing) {
      throw new NotFoundException(`Service not found: ${key}`);
    }
    if (this.database) {
      const result = await this.database.query<{
        id: string;
        biller_id: string;
        code: string;
        category: 'ELECTRICITY' | 'WATER' | 'TOPUP' | 'INTERNET';
        min_amount_piasters: string;
        max_amount_piasters: string;
        require_exact_amount: boolean;
        input_fields: FieldSpec[];
        active: boolean;
      }>(
        `
          UPDATE biller_services bs
          SET active = COALESCE($3, bs.active),
              require_exact_amount = COALESCE($4, bs.require_exact_amount)
          FROM billers b
          WHERE bs.biller_id = b.id
            AND b.code = $1
            AND bs.code = $2
          RETURNING bs.id, bs.biller_id, bs.code, bs.category,
                    bs.min_amount_piasters::text, bs.max_amount_piasters::text,
                    bs.require_exact_amount, bs.input_fields, bs.active
        `,
        [
          billerCode.trim().toUpperCase(),
          serviceCode.trim().toUpperCase(),
          patch.active ?? null,
          patch.requireExactAmount ?? null,
        ],
      );
      const row = result.rows[0];
      if (!row) {
        throw new NotFoundException(`Service not found: ${key}`);
      }
      await this.audit?.record({
        actorAccountId: actorAccountId ?? null,
        action: 'BILLER_SERVICE_UPDATED',
        targetType: 'BILLER_SERVICE',
        targetId: key,
        reason: `Updated service active=${String(row.active)}`,
      });
      return {
        id: row.id,
        billerId: row.biller_id,
        billerCode: billerCode.trim().toUpperCase(),
        code: row.code,
        category: row.category,
        minAmountPiasters: row.min_amount_piasters,
        maxAmountPiasters: row.max_amount_piasters,
        requireExactAmount: row.require_exact_amount,
        inputFields: row.input_fields,
        active: row.active,
      };
    }

    const updated: BillerServiceRecord = {
      ...existing!,
      active: patch.active ?? existing!.active,
      requireExactAmount: patch.requireExactAmount ?? existing!.requireExactAmount,
    };
    this.services.set(key, updated);
    await this.audit?.record({
      actorAccountId: actorAccountId ?? null,
      action: 'BILLER_SERVICE_UPDATED',
      targetType: 'BILLER_SERVICE',
      targetId: key,
      reason: `Updated service active=${String(updated.active)}`,
    });
    return updated;
  }
}

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

@Controller('billers')
export class BillerCatalogController {
  constructor(private readonly catalog: BillerCatalogService) {}

  @Get()
  listBillers() {
    return this.catalog.listBillers(false);
  }

  @Get('all')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  listAllBillers() {
    return this.catalog.listBillers(true);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  createBiller(
    @Body() body: { code: string; name: string; protocol: string; active?: boolean },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.catalog.addBiller(body, req.user?.sub);
  }

  @Patch(':code')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  updateBiller(
    @Param('code') code: string,
    @Body() body: { name?: string; protocol?: string; active?: boolean },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.catalog.updateBiller(code, body, req.user?.sub);
  }

  @Post(':code/services')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  addService(
    @Param('code') code: string,
    @Body()
    body: {
      code: string;
      category: 'ELECTRICITY' | 'WATER' | 'TOPUP' | 'INTERNET';
      minAmountPiasters: string;
      maxAmountPiasters: string;
      requireExactAmount?: boolean;
      inputFields?: FieldSpec[];
      active?: boolean;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.catalog.addService(code, body, req.user?.sub);
  }

  @Patch(':code/services/:serviceCode')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  updateService(
    @Param('code') code: string,
    @Param('serviceCode') serviceCode: string,
    @Body() body: { active?: boolean; requireExactAmount?: boolean },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.catalog.updateService(code, serviceCode, body, req.user?.sub);
  }
}
