import type { PromotionConfig } from '../../shared/config.service.js';
import { Money } from '../../shared/money.js';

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
    return Money.max(amount.bps(this.rateBps), this.minFee);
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
    if (this.isPromotionActive(billerCode, at)) {
      return Money.ZERO;
    }
    return this.baseStrategy.fee(amount, billerCode, at);
  }

  private isPromotionActive(billerCode?: string, at?: Date): boolean {
    if (!this.promotion.enabled || !billerCode || at === undefined) {
      return false;
    }
    if (billerCode.toUpperCase() !== this.promotion.billerCode.toUpperCase()) {
      return false;
    }
    const time = at.getTime();
    return (
      time >= new Date(this.promotion.startAt).getTime() &&
      time <= new Date(this.promotion.endAt).getTime()
    );
  }
}
