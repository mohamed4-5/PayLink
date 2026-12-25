import { basisPointsOf, parsePiasters } from '../../shared/money.js';

/**
 * Fee calculation for PayLink (brief section 2.6).
 *
 * Pattern: Strategy. Each biller category maps to one FeeStrategy
 * (fixed, percentage with minimum, tiered). A promotion rule is applied on top
 * so that no strategy needs to know about promotions; createFeeStrategy is the
 * factory that turns configuration into strategies.
 * All money is in integer piasters (bigint), never floating point.
 */

export interface FeeStrategy {
  readonly kind: string;
  feeFor(amountPiasters: bigint): bigint;
}

export class FixedFeeStrategy implements FeeStrategy {
  readonly kind = 'FIXED';
  constructor(private readonly feePiasters: bigint) {
    if (feePiasters < 0n) throw new Error('Fixed fee must be >= 0');
  }
  feeFor(): bigint {
    return this.feePiasters;
  }
}

export class PercentageFeeStrategy implements FeeStrategy {
  readonly kind = 'PERCENTAGE';
  constructor(
    private readonly rateBps: bigint,
    private readonly minFeePiasters: bigint,
  ) {
    if (rateBps < 0n || minFeePiasters < 0n) {
      throw new Error('Percentage fee rate and minimum must be >= 0');
    }
  }
  feeFor(amountPiasters: bigint): bigint {
    const fee = basisPointsOf(amountPiasters, this.rateBps);
    return fee < this.minFeePiasters ? this.minFeePiasters : fee;
  }
}

export interface FeeTier {
  /** Inclusive upper bound; null means "no upper bound". */
  readonly upToPiasters: bigint | null;
  readonly feePiasters: bigint;
}

export class TieredFeeStrategy implements FeeStrategy {
  readonly kind = 'TIERED';
  private readonly tiers: readonly FeeTier[];
  constructor(tiers: readonly FeeTier[]) {
    if (tiers.length === 0)
      throw new Error('Tiered fee needs at least one tier');
    this.tiers = [...tiers].sort((a, b) => {
      if (a.upToPiasters === null) return 1;
      if (b.upToPiasters === null) return -1;
      return a.upToPiasters < b.upToPiasters ? -1 : 1;
    });
    if (this.tiers[this.tiers.length - 1].upToPiasters !== null) {
      throw new Error('Last fee tier must be open-ended (upToPiasters = null)');
    }
  }
  feeFor(amountPiasters: bigint): bigint {
    for (const tier of this.tiers) {
      if (tier.upToPiasters === null || amountPiasters <= tier.upToPiasters) {
        return tier.feePiasters;
      }
    }
    /* c8 ignore next */
    throw new Error('unreachable: open-ended tier missing');
  }
}

/** Promotion rule: waives the fee of one biller during a time window. */
export class PromotionFeeDecorator {
  constructor(
    private readonly billerCode: string,
    private readonly startsAt: Date,
    private readonly endsAt: Date,
  ) {}
  applies(billerCode: string, at: Date): boolean {
    return (
      billerCode === this.billerCode &&
      at.getTime() >= this.startsAt.getTime() &&
      at.getTime() <= this.endsAt.getTime()
    );
  }
}

export type FeeRuleConfig =
  | { readonly type: 'FIXED'; readonly feePiasters: string }
  | {
      readonly type: 'PERCENTAGE';
      readonly rateBps: number;
      readonly minFeePiasters: string;
    }
  | {
      readonly type: 'TIERED';
      readonly tiers: ReadonlyArray<{
        readonly upToPiasters: string | null;
        readonly feePiasters: string;
      }>;
    };

export interface PromotionConfig {
  readonly billerCode: string;
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface FeeRulesConfig {
  readonly byCategory: Readonly<Record<string, FeeRuleConfig>>;
  readonly agentCommissionBps: number;
  readonly promotion: PromotionConfig | null;
}

export const DEFAULT_FEE_RULES: FeeRulesConfig = {
  byCategory: {
    ELECTRICITY: { type: 'FIXED', feePiasters: '250' },
    WATER: { type: 'FIXED', feePiasters: '250' },
    MOBILE: { type: 'PERCENTAGE', rateBps: 150, minFeePiasters: '100' },
    INTERNET: {
      type: 'TIERED',
      tiers: [
        { upToPiasters: '20000', feePiasters: '200' },
        { upToPiasters: null, feePiasters: '400' },
      ],
    },
  },
  agentCommissionBps: 4000,
  promotion: null,
};

export interface PolicyQuoteRequest {
  readonly billerCode: string;
  readonly category: string;
  readonly amountPiasters: bigint;
  readonly hasAgent: boolean;
  readonly at: Date;
}

export interface PolicyQuote {
  readonly amountPiasters: bigint;
  readonly feePiasters: bigint;
  readonly commissionPiasters: bigint;
  readonly totalPiasters: bigint;
  readonly strategy: string;
  readonly promotionApplied: boolean;
}

const toPiasters = parsePiasters;

/** Factory: builds the strategy for one configured rule. */
export function createFeeStrategy(rule: FeeRuleConfig): FeeStrategy {
  switch (rule.type) {
    case 'FIXED':
      return new FixedFeeStrategy(toPiasters(rule.feePiasters, 'feePiasters'));
    case 'PERCENTAGE':
      if (!Number.isInteger(rule.rateBps) || rule.rateBps < 0) {
        throw new Error('rateBps must be a non-negative integer');
      }
      return new PercentageFeeStrategy(
        BigInt(rule.rateBps),
        toPiasters(rule.minFeePiasters, 'minFeePiasters'),
      );
    case 'TIERED':
      return new TieredFeeStrategy(
        rule.tiers.map((t) => ({
          upToPiasters:
            t.upToPiasters === null
              ? null
              : toPiasters(t.upToPiasters, 'upToPiasters'),
          feePiasters: toPiasters(t.feePiasters, 'feePiasters'),
        })),
      );
    default:
      throw new Error(
        `Unknown fee rule type: ${(rule as { type: string }).type}`,
      );
  }
}

export class FeePolicy {
  private constructor(
    private readonly strategies: ReadonlyMap<string, FeeStrategy>,
    private readonly commissionBps: bigint,
    private readonly promotion: PromotionFeeDecorator | null,
  ) {}

  static fromConfig(config: FeeRulesConfig): FeePolicy {
    const strategies = new Map<string, FeeStrategy>();
    for (const [category, rule] of Object.entries(config.byCategory)) {
      strategies.set(category.toUpperCase(), createFeeStrategy(rule));
    }
    if (
      !Number.isInteger(config.agentCommissionBps) ||
      config.agentCommissionBps < 0 ||
      config.agentCommissionBps > 10_000
    ) {
      throw new Error(
        'agentCommissionBps must be an integer between 0 and 10000',
      );
    }
    let promotion: PromotionFeeDecorator | null = null;
    if (config.promotion) {
      const startsAt = new Date(config.promotion.startsAt);
      const endsAt = new Date(config.promotion.endsAt);
      if (
        Number.isNaN(startsAt.getTime()) ||
        Number.isNaN(endsAt.getTime()) ||
        endsAt < startsAt
      ) {
        throw new Error('Promotion needs valid startsAt <= endsAt');
      }
      promotion = new PromotionFeeDecorator(
        config.promotion.billerCode,
        startsAt,
        endsAt,
      );
    }
    return new FeePolicy(
      strategies,
      BigInt(config.agentCommissionBps),
      promotion,
    );
  }

  quote(request: PolicyQuoteRequest): PolicyQuote {
    const strategy = this.strategies.get(request.category.toUpperCase());
    if (!strategy) {
      throw new Error(
        `No fee rule configured for category ${request.category}`,
      );
    }
    const promotionApplied =
      this.promotion?.applies(request.billerCode, request.at) ?? false;
    const feePiasters = promotionApplied
      ? 0n
      : strategy.feeFor(request.amountPiasters);
    const commissionPiasters =
      request.hasAgent && feePiasters > 0n
        ? basisPointsOf(feePiasters, this.commissionBps)
        : 0n;
    return {
      amountPiasters: request.amountPiasters,
      feePiasters,
      commissionPiasters,
      totalPiasters: request.amountPiasters + feePiasters,
      strategy: strategy.kind,
      promotionApplied,
    };
  }
}
