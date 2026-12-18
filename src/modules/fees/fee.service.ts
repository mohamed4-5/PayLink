import { Injectable } from '@nestjs/common';
import {
  ConfigService,
  type FeeRuleConfig,
  type PromotionConfig,
} from '../../shared/config.service.js';
import { Money } from '../../shared/money.js';
import type {
  FeePort,
  FeeQuote,
  FeeQuoteRequest,
} from '../payment-processing/ports.js';
import {
  type FeeStrategy,
  FixedFeeStrategy,
  PercentageFeeStrategy,
  PromotionFeeStrategy,
  TieredFeeStrategy,
} from './fee-strategies.js';

export {
  type FeeStrategy,
  FixedFeeStrategy,
  PercentageFeeStrategy,
  PromotionFeeStrategy,
  TieredFeeStrategy,
} from './fee-strategies.js';

const NO_PROMOTION: PromotionConfig = {
  enabled: false,
  billerCode: '',
  startAt: '1970-01-01T00:00:00.000Z',
  endAt: '1970-01-01T00:00:00.000Z',
};

@Injectable()
export class FeeService implements FeePort {
  constructor(private readonly configService: ConfigService) {}

  async quote(request: FeeQuoteRequest): Promise<FeeQuote> {
    const [rules, promotion] = await Promise.all([
      this.configService.get<Record<string, FeeRuleConfig>>('fee_rules'),
      this.configService.get<PromotionConfig>('promotion', NO_PROMOTION),
    ]);

    const category = this.resolveCategory(request.serviceCode);
    const strategy = new PromotionFeeStrategy(
      this.buildStrategy(category, rules[category]),
      promotion,
    );

    const amount = Money.fromPiasters(request.amountPiasters);
    const fee = strategy.fee(amount, request.billerCode, request.at);
    const total = amount.add(fee);
    const commission = request.hasAgent
      ? await this.commission(fee)
      : Money.ZERO;

    return {
      amountPiasters: amount.toPiasters(),
      feePiasters: fee.toPiasters(),
      commissionPiasters: commission.toPiasters(),
      totalPiasters: total.toPiasters(),
    };
  }

  async commission(actualFee: Money): Promise<Money> {
    if (actualFee.isZero() || actualFee.isNegative()) {
      return Money.ZERO;
    }
    const commissionBps = await this.configService.get<number>(
      'agent_commission_bps',
      4000,
    );
    return actualFee.bps(commissionBps);
  }

  private resolveCategory(serviceCode: string): string {
    const upper = serviceCode.trim().toUpperCase();
    if (upper.includes('ELEC')) return 'ELECTRICITY';
    if (upper.includes('WATER') || upper.includes('AQUA')) return 'WATER';
    if (upper.includes('TOPUP') || upper.includes('MOBILE')) return 'TOPUP';
    if (upper.includes('NET') || upper.includes('INTERNET')) return 'INTERNET';
    return upper;
  }

  private buildStrategy(
    category: string,
    rule: FeeRuleConfig | undefined,
  ): FeeStrategy {
    if (!rule) {
      throw new Error(`No fee rule configured for category "${category}"`);
    }
    if (rule.fixedFeePiasters !== undefined) {
      return new FixedFeeStrategy(Money.fromPiasters(rule.fixedFeePiasters));
    }
    if (rule.rateBps !== undefined && rule.minFeePiasters !== undefined) {
      return new PercentageFeeStrategy(
        rule.rateBps,
        Money.fromPiasters(rule.minFeePiasters),
      );
    }
    if (
      rule.tierThresholdPiasters !== undefined &&
      rule.lowTierFeePiasters !== undefined &&
      rule.highTierFeePiasters !== undefined
    ) {
      return new TieredFeeStrategy(
        Money.fromPiasters(rule.tierThresholdPiasters),
        Money.fromPiasters(rule.lowTierFeePiasters),
        Money.fromPiasters(rule.highTierFeePiasters),
      );
    }
    throw new Error(`Invalid fee rule configuration for category "${category}"`);
  }
}
