/**
 * Money helpers. PayLink stores every amount as an integer number of piasters
 * (1 EGP = 100 piasters) in a bigint, so no floating point is ever involved.
 */

/** Percentage of an amount given in basis points (1 bp = 0.01%), rounded half-up. */
export function basisPointsOf(amountPiasters: bigint, bps: bigint): bigint {
  return (amountPiasters * bps + 5_000n) / 10_000n;
}

/** Parses a non-negative integer piaster string such as "35000". */
export function parsePiasters(value: unknown, field = 'amount'): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`Invalid piaster value for ${field}: ${String(value)}`);
  }
  return BigInt(value);
}

/** Converts an EGP decimal string ("350.00") to piasters without floats. */
export function egpToPiasters(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid EGP amount: ${value}`);
  const fraction = (match[2] ?? '').padEnd(2, '0');
  return BigInt(match[1]) * 100n + BigInt(fraction);
}

/** Formats piasters as an EGP decimal string ("350.00"). */
export function piastersToEgp(piasters: bigint): string {
  const negative = piasters < 0n;
  const abs = negative ? -piasters : piasters;
  const whole = abs / 100n;
  const fraction = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}
