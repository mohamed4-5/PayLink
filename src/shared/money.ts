/**
 * Immutable monetary value object stored as integer piasters (BIGINT).
 * Never uses floating-point arithmetic.
 */
export class Money {
  private readonly piasters: bigint;

  private constructor(piasters: bigint) {
    this.piasters = piasters;
  }

  static readonly ZERO = new Money(0n);

  static fromPiasters(value: bigint | string): Money {
    if (typeof value === 'bigint') {
      return new Money(value);
    }
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid piaster amount: "${value}"`);
    }
    return new Money(BigInt(trimmed));
  }

  /**
   * Parse an EGP decimal string (up to 2 decimal places) into exact integer piasters.
   * Examples: "10" -> 1000n, "2.50" -> 250n, "0.05" -> 5n, "-1.25" -> -125n.
   */
  static egp(amount: string): Money {
    const trimmed = amount.trim();
    const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
    if (!match) {
      throw new Error(`Invalid EGP amount string: "${amount}"`);
    }
    const sign = match[1] === '-' ? -1n : 1n;
    const pounds = BigInt(match[2]);
    const frac = (match[3] ?? '').padEnd(2, '0');
    const piasterPart = BigInt(frac || '0');
    return new Money(sign * (pounds * 100n + piasterPart));
  }

  toPiasters(): bigint {
    return this.piasters;
  }

  toPiastersString(): string {
    return this.piasters.toString();
  }

  toEgpString(): string {
    const negative = this.piasters < 0n;
    const abs = negative ? -this.piasters : this.piasters;
    const pounds = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, '0');
    return `${negative ? '-' : ''}${pounds.toString()}.${frac}`;
  }

  add(other: Money): Money {
    return new Money(this.piasters + other.piasters);
  }

  subtract(other: Money): Money {
    return new Money(this.piasters - other.piasters);
  }

  negate(): Money {
    return new Money(-this.piasters);
  }

  /**
   * Compute a percentage using exact integer basis-point arithmetic (round half-up).
   * Example: Money.egp("100").percent("1.5") -> 150 piasters (1.50 EGP).
   */
  percent(rate: string): Money {
    const trimmed = rate.trim();
    const match = /^(\d+)(?:\.(\d{1,4}))?$/.exec(trimmed);
    if (!match) {
      throw new Error(`Invalid percentage rate: "${rate}"`);
    }
    const whole = BigInt(match[1]);
    const fracStr = match[2] ?? '';
    const scale = 10n ** BigInt(fracStr.length);
    const rateNumerator = whole * scale + BigInt(fracStr || '0');
    const denominator = 100n * scale;

    const negative = this.piasters < 0n;
    const abs = negative ? -this.piasters : this.piasters;
    const result = (abs * rateNumerator + denominator / 2n) / denominator;
    return new Money(negative ? -result : result);
  }

  /**
   * Multiply by basis points (1% = 100 bps) with half-up integer rounding.
   */
  bps(basisPoints: number | bigint): Money {
    const bps = BigInt(basisPoints);
    if (bps < 0n) {
      throw new Error(`Basis points must be non-negative: ${bps.toString()}`);
    }
    const negative = this.piasters < 0n;
    const abs = negative ? -this.piasters : this.piasters;
    const result = (abs * bps + 5000n) / 10000n;
    return new Money(negative ? -result : result);
  }

  isNegative(): boolean {
    return this.piasters < 0n;
  }

  isZero(): boolean {
    return this.piasters === 0n;
  }

  isPositive(): boolean {
    return this.piasters > 0n;
  }

  compareTo(other: Money): -1 | 0 | 1 {
    if (this.piasters < other.piasters) return -1;
    if (this.piasters > other.piasters) return 1;
    return 0;
  }

  equals(other: Money): boolean {
    return this.piasters === other.piasters;
  }

  static max(a: Money, b: Money): Money {
    return a.compareTo(b) >= 0 ? a : b;
  }

  static min(a: Money, b: Money): Money {
    return a.compareTo(b) <= 0 ? a : b;
  }

  toJSON(): string {
    return this.piasters.toString();
  }
}
