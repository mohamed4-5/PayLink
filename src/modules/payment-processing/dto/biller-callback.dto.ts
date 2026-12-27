import type { BillerStatus } from '../ports.js';

export interface ValidatedBillerCallbackInput {
  readonly reference: string;
  readonly status: BillerStatus;
  readonly billerReference?: string;
  readonly errorCode?: string;
  readonly reason?: string;
}

export class BillerCallbackDto {
  reference!: string;
  status!: BillerStatus;
  billerReference?: string;
  errorCode?: string;
  reason?: string;
}

interface ValidationIssue {
  readonly path?: ReadonlyArray<string>;
  readonly message: string;
}

const ALLOWED_STATUSES = new Set<BillerStatus>(['PAID', 'FAILED', 'UNKNOWN']);

export const billerCallbackSchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'paylink',
    validate(
      value: unknown,
    ):
      | { readonly value: ValidatedBillerCallbackInput }
      | { readonly issues: ReadonlyArray<ValidationIssue> } {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'Callback body must be a JSON object' }] };
      }

      const raw = value as Record<string, unknown>;
      const issues: ValidationIssue[] = [];

      const reference =
        typeof raw.reference === 'string' && raw.reference.trim().length > 0
          ? raw.reference.trim()
          : undefined;
      if (!reference) {
        issues.push({
          path: ['reference'],
          message: 'reference must be a non-empty string',
        });
      }

      const status = raw.status as BillerStatus;
      if (typeof raw.status !== 'string' || !ALLOWED_STATUSES.has(status)) {
        issues.push({
          path: ['status'],
          message: 'status must be one of PAID, FAILED, UNKNOWN',
        });
      }

      const readOptionalString = (field: string): string | undefined => {
        const candidate = raw[field];
        if (candidate === undefined) {
          return undefined;
        }
        if (typeof candidate !== 'string') {
          issues.push({
            path: [field],
            message: `${field} must be a string when provided`,
          });
          return undefined;
        }
        return candidate.trim();
      };

      const billerReference = readOptionalString('billerReference');
      const errorCode = readOptionalString('errorCode');
      const reason = readOptionalString('reason');

      if (issues.length > 0 || !reference) {
        return { issues };
      }

      return {
        value: {
          reference,
          status,
          ...(billerReference !== undefined ? { billerReference } : {}),
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
  },
};
