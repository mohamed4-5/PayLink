import { piastersToEgp } from '../../shared/money.js';

/**
 * Fraud checks (brief section 2.2 step 4 and 2.6).
 *
 * Pattern: Chain of Responsibility. Each rule either rejects the payment or
 * passes it to the next rule. New rules are added by inserting a link, without
 * touching the payment orchestrator.
 */

export interface FraudLimits {
  readonly minPaymentPiasters: bigint;
  readonly maxPaymentPiasters: bigint;
  readonly dailyLimitBasicPiasters: bigint;
  readonly dailyLimitVerifiedPiasters: bigint;
  readonly velocityMaxPayments: number;
  readonly velocityWindowMs: number;
  readonly velocityBlockMs: number;
}

export const DEFAULT_LIMITS: FraudLimits = {
  minPaymentPiasters: 500n,
  maxPaymentPiasters: 1_000_000n,
  dailyLimitBasicPiasters: 500_000n,
  dailyLimitVerifiedPiasters: 3_000_000n,
  velocityMaxPayments: 5,
  velocityWindowMs: 60_000,
  velocityBlockMs: 10 * 60_000,
};

/** Facts loaded from the database for the paying account. */
export interface FraudFacts {
  readonly accountStatus: 'ACTIVE' | 'BLOCKED';
  readonly blockedUntil: Date | null;
  readonly verificationLevel: 'BASIC' | 'VERIFIED';
  /** Amount already paid today, excluding the payment being checked. */
  readonly spentTodayPiasters: bigint;
  /** Payments created in the velocity window, including the one being checked. */
  readonly paymentsInVelocityWindow: number;
}

export interface FraudRequest {
  readonly amountPiasters: bigint;
  readonly now: Date;
}

export interface RuleVerdict {
  readonly passed: boolean;
  readonly reason?: string;
  readonly ruleName?: string;
  readonly blockAccountUntil?: Date;
}

export abstract class FraudRule {
  abstract readonly name: string;
  private next: FraudRule | null = null;

  setNext(rule: FraudRule): FraudRule {
    this.next = rule;
    return rule;
  }

  evaluate(request: FraudRequest, facts: FraudFacts): RuleVerdict {
    const rejection = this.check(request, facts);
    if (rejection) {
      return { passed: false, ruleName: this.name, ...rejection };
    }
    return this.next ? this.next.evaluate(request, facts) : { passed: true };
  }

  ruleNames(): string[] {
    return [this.name, ...(this.next ? this.next.ruleNames() : [])];
  }

  /** Returns a rejection, or null to pass the request along the chain. */
  protected abstract check(
    request: FraudRequest,
    facts: FraudFacts,
  ): Omit<RuleVerdict, 'passed' | 'ruleName'> | null;
}

export class AccountBlockedRule extends FraudRule {
  readonly name = 'AccountBlockedRule';
  protected check(request: FraudRequest, facts: FraudFacts) {
    if (facts.accountStatus === 'BLOCKED') {
      return { reason: 'Account is blocked' };
    }
    if (
      facts.blockedUntil &&
      facts.blockedUntil.getTime() > request.now.getTime()
    ) {
      return {
        reason: `Account is temporarily blocked until ${facts.blockedUntil.toISOString()}`,
      };
    }
    return null;
  }
}

export class AmountRangeRule extends FraudRule {
  readonly name = 'AmountRangeRule';
  constructor(private readonly limits: FraudLimits) {
    super();
  }
  protected check(request: FraudRequest) {
    if (request.amountPiasters < this.limits.minPaymentPiasters) {
      return {
        reason: `Amount is below the minimum single payment (${piastersToEgp(this.limits.minPaymentPiasters)} EGP)`,
      };
    }
    if (request.amountPiasters > this.limits.maxPaymentPiasters) {
      return {
        reason: `Amount is above the maximum single payment (${piastersToEgp(this.limits.maxPaymentPiasters)} EGP)`,
      };
    }
    return null;
  }
}

export class VelocityRule extends FraudRule {
  readonly name = 'VelocityRule';
  constructor(private readonly limits: FraudLimits) {
    super();
  }
  protected check(request: FraudRequest, facts: FraudFacts) {
    if (facts.paymentsInVelocityWindow > this.limits.velocityMaxPayments) {
      return {
        reason: `More than ${this.limits.velocityMaxPayments} payments in ${
          this.limits.velocityWindowMs / 1000
        } seconds; account blocked for ${this.limits.velocityBlockMs / 60_000} minutes`,
        blockAccountUntil: new Date(
          request.now.getTime() + this.limits.velocityBlockMs,
        ),
      };
    }
    return null;
  }
}

export class DailyLimitRule extends FraudRule {
  readonly name = 'DailyLimitRule';
  constructor(private readonly limits: FraudLimits) {
    super();
  }
  protected check(request: FraudRequest, facts: FraudFacts) {
    const limit =
      facts.verificationLevel === 'VERIFIED'
        ? this.limits.dailyLimitVerifiedPiasters
        : this.limits.dailyLimitBasicPiasters;
    if (facts.spentTodayPiasters + request.amountPiasters > limit) {
      return {
        reason: `Payment exceeds the daily limit of ${piastersToEgp(limit)} EGP for ${facts.verificationLevel.toLowerCase()} accounts`,
      };
    }
    return null;
  }
}

/** Builds the default chain: blocked -> amount range -> velocity -> daily limit. */
export function buildFraudChain(limits: FraudLimits): FraudRule {
  const head = new AccountBlockedRule();
  head
    .setNext(new AmountRangeRule(limits))
    .setNext(new VelocityRule(limits))
    .setNext(new DailyLimitRule(limits));
  return head;
}
