import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { PgExecutor } from '../../infrastructure/postgres/pg-transaction.js';
import { ConfigService } from '../config/config.service.js';
import type {
  FeePort,
  FeeQuote,
  FeeQuoteRequest,
  TransactionContext,
} from '../payment-processing/ports.js';
import { FeePolicy, type FeeRulesConfig } from './fee-policy.js';

/** FeePort adapter: loads the configured rules and the service category, then asks FeePolicy. */
@Injectable()
export class FeesService implements FeePort {
  private readonly db: PgExecutor;

  constructor(
    database: DatabaseService,
    private readonly config: ConfigService,
  ) {
    this.db = new PgExecutor(database);
  }

  async quote(
    request: FeeQuoteRequest,
    tx?: TransactionContext,
  ): Promise<FeeQuote> {
    const category = await this.categoryOf(
      request.billerCode,
      request.serviceCode,
      tx,
    );
    const policy = FeePolicy.fromConfig(
      await this.config.get<FeeRulesConfig>('fee_rules', tx),
    );
    const quote = policy.quote({ ...request, category });
    return {
      amountPiasters: quote.amountPiasters,
      feePiasters: quote.feePiasters,
      commissionPiasters: quote.commissionPiasters,
      totalPiasters: quote.totalPiasters,
    };
  }

  private async categoryOf(
    billerCode: string,
    serviceCode: string,
    tx?: TransactionContext,
  ): Promise<string> {
    const result = await this.db.query<{ category: string }>(
      tx,
      `SELECT s.category FROM biller_services s JOIN billers b ON b.id = s.biller_id
       WHERE b.code = $1 AND s.code = $2`,
      [billerCode, serviceCode],
    );
    if (!result.rows[0])
      throw new Error(`Unknown biller service ${billerCode}/${serviceCode}`);
    return result.rows[0].category;
  }
}
