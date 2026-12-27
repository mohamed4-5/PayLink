import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';

export interface InputFieldSpec {
  label: string;
  pattern?: string;
  required?: boolean;
}

export interface ServiceInput {
  code: string;
  category: string;
  minAmountPiasters: string;
  maxAmountPiasters: string;
  requireExactAmount?: boolean;
  inputFields: Record<string, InputFieldSpec>;
  active?: boolean;
}

const CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
const PIASTERS = /^\d+$/;

/** Biller Catalog module: billers, services, required input fields, amounts, active flag. */
@Injectable()
export class BillerCatalogService {
  constructor(private readonly database: DatabaseService) {}

  /** Public catalog (FR-7): only active billers and services. */
  async listActive() {
    return this.list(true);
  }

  async list(activeOnly: boolean) {
    const result = await this.database.query<{
      code: string;
      name: string;
      protocol: string;
      category: string | null;
      active: boolean;
      services: unknown;
    }>(
      `SELECT b.code, b.name, b.protocol, b.category, b.active,
         COALESCE(json_agg(json_build_object(
           'code', s.code, 'category', s.category,
           'minAmountPiasters', s.min_amount_piasters::text,
           'maxAmountPiasters', s.max_amount_piasters::text,
           'requireExactAmount', s.require_exact_amount,
           'inputFields', s.input_fields, 'active', s.active) ORDER BY s.code)
           FILTER (WHERE s.id IS NOT NULL AND ($1 = FALSE OR s.active)), '[]') AS services
       FROM billers b LEFT JOIN biller_services s ON s.biller_id = b.id
       WHERE ($1 = FALSE OR b.active)
       GROUP BY b.id ORDER BY b.code`,
      [activeOnly],
    );
    return result.rows;
  }

  async get(code: string) {
    const all = await this.list(false);
    const biller = all.find((b) => b.code === code);
    if (!biller) throw new NotFoundException(`Biller ${code} not found`);
    return biller;
  }

  async createBiller(
    input: {
      code: string;
      name: string;
      protocol: string;
      category: string;
      services?: ServiceInput[];
    },
    actorId: string,
  ) {
    if (!input || !CODE.test(input.code ?? ''))
      throw new BadRequestException('code must be UPPER_SNAKE_CASE');
    if (typeof input.name !== 'string' || input.name.trim().length < 2)
      throw new BadRequestException('name is required');
    if (typeof input.protocol !== 'string' || !input.protocol)
      throw new BadRequestException('protocol is required');
    try {
      await this.database.transaction(async (client) => {
        const biller = await client.query<{ id: string }>(
          `INSERT INTO billers (code, name, protocol, category) VALUES ($1, $2, $3, $4) RETURNING id`,
          [
            input.code,
            input.name.trim(),
            input.protocol,
            input.category ?? null,
          ],
        );
        await client.query(
          `INSERT INTO wallets (account_id, biller_id, kind)
           SELECT id, $1, 'BILLER_PAYABLE' FROM accounts WHERE phone = 'SYSTEM_INTERNAL'`,
          [biller.rows[0].id],
        );
        for (const service of input.services ?? []) {
          await this.insertService(client, biller.rows[0].id, service);
        }
        await this.audit(
          client,
          actorId,
          'BILLER_CREATED',
          input.code,
          JSON.stringify(input),
        );
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new ConflictException(`Biller ${input.code} already exists`);
      throw error;
    }
    return this.get(input.code);
  }

  async updateBiller(
    code: string,
    input: { name?: string; active?: boolean },
    actorId: string,
  ) {
    await this.database.transaction(async (client) => {
      const result = await client.query(
        `UPDATE billers SET name = COALESCE($2, name), active = COALESCE($3, active) WHERE code = $1`,
        [
          code,
          input?.name ?? null,
          typeof input?.active === 'boolean' ? input.active : null,
        ],
      );
      if (result.rowCount !== 1)
        throw new NotFoundException(`Biller ${code} not found`);
      await this.audit(
        client,
        actorId,
        input?.active === false ? 'BILLER_DISABLED' : 'BILLER_UPDATED',
        code,
        JSON.stringify(input),
      );
    });
    return this.get(code);
  }

  async addService(billerCode: string, input: ServiceInput, actorId: string) {
    try {
      await this.database.transaction(async (client) => {
        const biller = await client.query<{ id: string }>(
          `SELECT id FROM billers WHERE code = $1`,
          [billerCode],
        );
        if (!biller.rows[0])
          throw new NotFoundException(`Biller ${billerCode} not found`);
        await this.insertService(client, biller.rows[0].id, input);
        await this.audit(
          client,
          actorId,
          'BILLER_SERVICE_CREATED',
          `${billerCode}/${input.code}`,
          JSON.stringify(input),
        );
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new ConflictException('Service already exists');
      throw error;
    }
    return this.get(billerCode);
  }

  async updateService(
    billerCode: string,
    serviceCode: string,
    input: Partial<ServiceInput>,
    actorId: string,
  ) {
    if (
      input?.minAmountPiasters !== undefined &&
      !PIASTERS.test(input.minAmountPiasters)
    ) {
      throw new BadRequestException('minAmountPiasters must be a digit string');
    }
    if (
      input?.maxAmountPiasters !== undefined &&
      !PIASTERS.test(input.maxAmountPiasters)
    ) {
      throw new BadRequestException('maxAmountPiasters must be a digit string');
    }
    await this.database.transaction(async (client) => {
      const result = await client.query(
        `UPDATE biller_services s SET
           min_amount_piasters = COALESCE($3::bigint, s.min_amount_piasters),
           max_amount_piasters = COALESCE($4::bigint, s.max_amount_piasters),
           require_exact_amount = COALESCE($5, s.require_exact_amount),
           input_fields = COALESCE($6::jsonb, s.input_fields),
           active = COALESCE($7, s.active)
         FROM billers b WHERE b.id = s.biller_id AND b.code = $1 AND s.code = $2`,
        [
          billerCode,
          serviceCode,
          input?.minAmountPiasters ?? null,
          input?.maxAmountPiasters ?? null,
          typeof input?.requireExactAmount === 'boolean'
            ? input.requireExactAmount
            : null,
          input?.inputFields ? JSON.stringify(input.inputFields) : null,
          typeof input?.active === 'boolean' ? input.active : null,
        ],
      );
      if (result.rowCount !== 1)
        throw new NotFoundException(
          `Service ${billerCode}/${serviceCode} not found`,
        );
      await this.audit(
        client,
        actorId,
        'BILLER_SERVICE_UPDATED',
        `${billerCode}/${serviceCode}`,
        JSON.stringify(input),
      );
    });
    return this.get(billerCode);
  }

  /** Validates bill fields against the service definition (used before inquiry and payment). */
  async validateBillFields(
    billerCode: string,
    serviceCode: string,
    fields: Record<string, unknown>,
  ) {
    const biller = await this.get(billerCode);
    const service = (
      biller.services as Array<ServiceInput & { active: boolean }>
    ).find((s) => s.code === serviceCode);
    if (!biller.active || !service || !service.active) {
      throw new BadRequestException('biller unavailable');
    }
    for (const [name, spec] of Object.entries(service.inputFields ?? {})) {
      const value = fields?.[name];
      if (value === undefined || value === '') {
        if (spec.required)
          throw new BadRequestException(`${spec.label ?? name} is required`);
        continue;
      }
      if (
        typeof value !== 'string' ||
        (spec.pattern && !new RegExp(spec.pattern).test(value))
      ) {
        throw new BadRequestException(`${spec.label ?? name} is invalid`);
      }
    }
    return service;
  }

  private async insertService(
    client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
    billerId: string,
    s: ServiceInput,
  ) {
    if (!s || !CODE.test(s.code ?? ''))
      throw new BadRequestException('service code must be UPPER_SNAKE_CASE');
    if (
      !PIASTERS.test(s.minAmountPiasters ?? '') ||
      !PIASTERS.test(s.maxAmountPiasters ?? '')
    ) {
      throw new BadRequestException(
        'min/max amounts must be piaster digit strings',
      );
    }
    if (BigInt(s.minAmountPiasters) > BigInt(s.maxAmountPiasters))
      throw new BadRequestException('min must be <= max');
    await client.query(
      `INSERT INTO biller_services (biller_id, code, category, min_amount_piasters, max_amount_piasters, require_exact_amount, input_fields, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        billerId,
        s.code,
        s.category,
        s.minAmountPiasters,
        s.maxAmountPiasters,
        s.requireExactAmount ?? false,
        JSON.stringify(s.inputFields ?? {}),
        s.active ?? true,
      ],
    );
  }

  private async audit(
    client: any,
    actorId: string,
    action: string,
    target: string,
    reason: string,
  ) {
    await client.query(
      `INSERT INTO audit_logs (actor_account_id, action, target_type, target_id, reason) VALUES ($1, $2, 'BILLER', $3, $4)`,
      [actorId, action, target, reason],
    );
  }
}
