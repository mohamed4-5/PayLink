import { egpToPiasters } from '../../shared/money.js';

/**
 * Nightly reconciliation (brief section 2.2 step 9, FR-26, hard case 7).
 * Pure domain logic: compares a biller's settlement file with PayLink's own
 * payments and returns the differences to report and the Unknown payments that
 * can now be resolved.
 */

export interface SettlementRow {
  readonly paymentReference: string;
  readonly billerReference: string | null;
  readonly amountPiasters: bigint;
  readonly status: 'PAID' | 'FAILED';
}

export interface PaymentSnapshot {
  readonly id: string;
  readonly reference: string;
  readonly state: string;
  readonly amountPiasters: bigint;
  /** True when an Unknown payment has used all its re-query attempts. */
  readonly retriesExhausted: boolean;
}

export type DifferenceType =
  | 'PAID_AT_BILLER_NOT_COMPLETED'
  | 'FAILED_AT_BILLER_COMPLETED_AT_PAYLINK'
  | 'MISSING_AT_PAYLINK'
  | 'MISSING_AT_BILLER'
  | 'AMOUNT_MISMATCH';

export interface Difference {
  readonly type: DifferenceType;
  readonly paymentReference: string;
  readonly paymentId: string | null;
  readonly details: Readonly<Record<string, string | null>>;
}

export interface Resolution {
  readonly paymentId: string;
  readonly reference: string;
  readonly status: 'PAID' | 'FAILED';
  readonly billerReference?: string;
}

export interface ComparisonResult {
  readonly differences: Difference[];
  readonly resolutions: Resolution[];
}

const IN_FLIGHT = new Set(['UNKNOWN', 'SENT_TO_BILLER']);
const NOT_COMPLETED = new Set(['FAILED', 'REFUNDED', 'REJECTED']);

export function compareSettlement(
  rows: readonly SettlementRow[],
  payments: readonly PaymentSnapshot[],
): ComparisonResult {
  const differences: Difference[] = [];
  const resolutions: Resolution[] = [];
  const byReference = new Map(payments.map((p) => [p.reference, p]));
  const seen = new Set<string>();

  for (const r of rows) {
    seen.add(r.paymentReference);
    const p = byReference.get(r.paymentReference);
    if (!p) {
      differences.push({
        type: 'MISSING_AT_PAYLINK',
        paymentReference: r.paymentReference,
        paymentId: null,
        details: {
          fileStatus: r.status,
          fileAmountPiasters: r.amountPiasters.toString(),
        },
      });
      continue;
    }

    const outcome = classifyMatchedRow(r, p);
    if (outcome?.kind === 'resolution') resolutions.push(outcome.value);
    if (outcome?.kind === 'difference') differences.push(outcome.value);

    if (r.status === 'PAID' && r.amountPiasters !== p.amountPiasters) {
      differences.push({
        type: 'AMOUNT_MISMATCH',
        paymentReference: p.reference,
        paymentId: p.id,
        details: {
          fileAmountPiasters: r.amountPiasters.toString(),
          paylinkAmountPiasters: p.amountPiasters.toString(),
        },
      });
    }
  }

  for (const p of payments) {
    if (seen.has(p.reference)) continue;
    if (p.state === 'COMPLETED') {
      differences.push({
        type: 'MISSING_AT_BILLER',
        paymentReference: p.reference,
        paymentId: p.id,
        details: { paylinkState: p.state },
      });
    } else if (p.state === 'UNKNOWN' && p.retriesExhausted) {
      resolutions.push({
        paymentId: p.id,
        reference: p.reference,
        status: 'FAILED',
      });
    }
  }

  return { differences, resolutions };
}

type RowOutcome =
  | { readonly kind: 'resolution'; readonly value: Resolution }
  | { readonly kind: 'difference'; readonly value: Difference }
  | null;

/** Decides what a settlement row means for the PayLink payment it matches. */
function classifyMatchedRow(r: SettlementRow, p: PaymentSnapshot): RowOutcome {
  if (IN_FLIGHT.has(p.state)) {
    return {
      kind: 'resolution',
      value: {
        paymentId: p.id,
        reference: p.reference,
        status: r.status,
        ...(r.status === 'PAID' && r.billerReference
          ? { billerReference: r.billerReference }
          : {}),
      },
    };
  }
  if (r.status === 'PAID' && NOT_COMPLETED.has(p.state)) {
    return {
      kind: 'difference',
      value: {
        type: 'PAID_AT_BILLER_NOT_COMPLETED',
        paymentReference: p.reference,
        paymentId: p.id,
        details: { paylinkState: p.state, billerReference: r.billerReference },
      },
    };
  }
  if (r.status === 'FAILED' && p.state === 'COMPLETED') {
    return {
      kind: 'difference',
      value: {
        type: 'FAILED_AT_BILLER_COMPLETED_AT_PAYLINK',
        paymentReference: p.reference,
        paymentId: p.id,
        details: { paylinkState: p.state },
      },
    };
  }
  return null;
}

const CSV_HEADER = [
  'payment_reference',
  'biller_reference',
  'amount_egp',
  'status',
];

export function parseSettlementCsv(csv: string): SettlementRow[] {
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const header = (lines.shift() ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase());
  if (header.join(',') !== CSV_HEADER.join(',')) {
    throw new Error(`Settlement file header must be: ${CSV_HEADER.join(',')}`);
  }
  return lines.map((line, index) => {
    const [reference, billerReference, amount, status] = line
      .split(',')
      .map((c) => c.trim());
    const normalizedStatus = (status ?? '').toUpperCase();
    try {
      if (!reference) throw new Error('missing payment_reference');
      if (normalizedStatus !== 'PAID' && normalizedStatus !== 'FAILED') {
        throw new Error('status must be PAID or FAILED');
      }
      return {
        paymentReference: reference,
        billerReference: billerReference ? billerReference : null,
        amountPiasters: egpToPiasters(amount ?? ''),
        status: normalizedStatus,
      };
    } catch (error) {
      throw new Error(
        `Settlement file line ${index + 2}: ${(error as Error).message}`,
      );
    }
  });
}
