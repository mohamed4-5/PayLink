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

export interface FeeStrategy {
  fee(amount: Money, billerCode?: string, at?: Date): Money;
}

export class FixedFeeStrategy implements FeeStrategy {
  constructor(private readonly fixedFee: Money) {}

  fee(_amount: Money): Money {
    return this.fixedFee;
  }
}

export class PercentageFeeStrategy implements FeeStrategy {
  constructor(
    private readonly rateBps: number,
    private readonly minFee: Money,
  ) {}

  fee(amount: Money): Money {
    const calculated = amount.bps(this.rateBps);
    return Money.max(calculated, this.minFee);
  }
}

export class TieredFeeStrategy implements FeeStrategy {
  constructor(
    private readonly threshold: Money,
    private readonly lowTierFee: Money,
    private readonly highTierFee: Money,
  ) {}

  fee(amount: Money): Money {
    return amount.compareTo(this.threshold) <= 0
      ? this.lowTierFee
      : this.highTierFee;
  }
}

export class PromotionFeeStrategy implements FeeStrategy {
  constructor(
    private readonly baseStrategy: FeeStrategy,
    private readonly promotion: PromotionConfig,
  ) {}

  fee(amount: Money, billerCode?: string, at?: Date): Money {
    if (
      this.promotion.enabled &&
      billerCode &&
      billerCode.toUpperCase() === this.promotion.billerCode.toUpperCase() &&
      at !== undefined
    ) {
      const time = at.getTime();
      const start = new Date(this.promotion.startAt).getTime();
      const end = new Date(this.promotion.endAt).getTime();
      if (time >= start && time <= end) {
        return Money.ZERO;
      }
    }
    return this.baseStrategy.fee(amount, billerCode, at);
  }
}

@Injectable()
export class FeeService implements FeePort {
  constructor(private readonly configService: ConfigService) {}

  async quote(request: FeeQuoteRequest): Promise<FeeQuote> {
    const rules =
      await this.configService.get<Record<string, FeeRuleConfig>>('fee_rules');
    const promotion = await this.configService.get<PromotionConfig>(
      'promotion',
      {
        enabled: false,
        billerCode: '',
        startAt: '1970-01-01T00:00:00.000Z',
        endAt: '1970-01-01T00:00:00.000Z',
      },
    );

    const category = this.resolveCategory(request.serviceCode);
    const rule = rules[category];
    const baseStrategy = this.buildStrategy(category, rule);
    const strategy = new PromotionFeeStrategy(baseStrategy, promotion);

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
