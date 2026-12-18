export interface ValidatedCreatePaymentInput {
  readonly customerAccountId: string;
  readonly agentAccountId?: string;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly billFields: Record<string, unknown>;
}

export class CreatePaymentDto {
  customerAccountId!: string;
  agentAccountId?: string;
  billerCode!: string;
  serviceCode!: string;
  /** Positive integer amount in piasters encoded as decimal digits (e.g. "10000"). */
  amountPiasters!: string;
  billFields!: Record<string, unknown>;
}

interface ValidationIssue {
  readonly path?: ReadonlyArray<string>;
  readonly message: string;
}

const POSITIVE_DIGITS_REGEX = /^[1-9]\d*$/;

export const createPaymentSchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'paylink',
    validate(
      value: unknown,
    ):
      | { readonly value: ValidatedCreatePaymentInput }
      | { readonly issues: ReadonlyArray<ValidationIssue> } {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'Request body must be a JSON object' }] };
      }

      const raw = value as Record<string, unknown>;
      const issues: ValidationIssue[] = [];

      const readNonEmptyString = (field: string): string | undefined => {
        const candidate = raw[field];
        if (typeof candidate !== 'string' || candidate.trim().length === 0) {
          issues.push({
            path: [field],
            message: `${field} must be a non-empty string`,
          });
          return undefined;
        }
        return candidate.trim();
      };

      const customerAccountId = readNonEmptyString('customerAccountId');
      const billerCode = readNonEmptyString('billerCode');
      const serviceCode = readNonEmptyString('serviceCode');

      let agentAccountId: string | undefined;
      if (raw.agentAccountId !== undefined) {
        if (
          typeof raw.agentAccountId !== 'string' ||
          raw.agentAccountId.trim().length === 0
        ) {
          issues.push({
            path: ['agentAccountId'],
            message: 'agentAccountId must be a non-empty string when provided',
          });
        } else {
          agentAccountId = raw.agentAccountId.trim();
        }
      }

      let amountPiasters: bigint | undefined;
      const rawAmount = raw.amountPiasters;
      if (
        typeof rawAmount !== 'string' ||
        !POSITIVE_DIGITS_REGEX.test(rawAmount.trim())
      ) {
        issues.push({
          path: ['amountPiasters'],
          message:
            'amountPiasters must be a positive integer digit string (floating-point numbers are not permitted)',
        });
      } else {
        amountPiasters = BigInt(rawAmount.trim());
      }

      let billFields: Record<string, unknown> = {};
      if (raw.billFields !== undefined) {
        if (
          raw.billFields === null ||
          typeof raw.billFields !== 'object' ||
          Array.isArray(raw.billFields)
        ) {
          issues.push({
            path: ['billFields'],
            message: 'billFields must be a JSON object',
          });
        } else {
          billFields = raw.billFields as Record<string, unknown>;
        }
      }

      if (
        issues.length > 0 ||
        !customerAccountId ||
        !billerCode ||
        !serviceCode ||
        amountPiasters === undefined
      ) {
        return { issues };
      }

      return {
        value: {
          customerAccountId,
          ...(agentAccountId !== undefined ? { agentAccountId } : {}),
          billerCode,
          serviceCode,
          amountPiasters,
          billFields,
        },
      };
    },
  },
};
