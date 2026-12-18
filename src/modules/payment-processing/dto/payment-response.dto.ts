import type { PaymentStatus } from '../payment-state-machine.js';
import type { PaymentRecord, PaymentStateChangeRecord } from '../ports.js';

export class PaymentStateChangeDto {
  id!: string;
  fromState!: PaymentStatus | null;
  toState!: PaymentStatus;
  reason?: string;
  changedAt!: string;
}

export class PaymentResponseDto {
  id!: string;
  reference!: string;
  billerReference!: string | null;
  customerAccountId!: string;
  agentAccountId!: string | null;
  billerCode!: string;
  serviceCode!: string;
  billFields!: Record<string, unknown>;
  state!: PaymentStatus;
  amountPiasters!: string;
  feePiasters!: string;
  commissionPiasters!: string;
  totalPiasters!: string;
  failureReason!: string | null;
  retryAttempt!: number;
  nextRetryAt!: string | null;
  createdAt!: string;
  updatedAt!: string;
  stateHistory?: readonly PaymentStateChangeDto[];
}

export class ProcessPaymentHttpResponseDto {
  replayed!: boolean;
  payment!: PaymentResponseDto;
}

export class CallbackHttpResponseDto {
  outcome!: 'APPLIED' | 'IGNORED_DUPLICATE';
  payment!: PaymentResponseDto;
}

export function toPaymentResponseDto(
  payment: PaymentRecord,
  stateHistory?: readonly PaymentStateChangeRecord[],
): PaymentResponseDto {
  return {
    id: payment.id,
    reference: payment.reference,
    billerReference: payment.billerReference,
    customerAccountId: payment.customerAccountId,
    agentAccountId: payment.agentAccountId,
    billerCode: payment.billerCode,
    serviceCode: payment.serviceCode,
    billFields: payment.billFields,
    state: payment.state,
    amountPiasters: payment.amountPiasters.toString(),
    feePiasters: payment.feePiasters.toString(),
    commissionPiasters: payment.commissionPiasters.toString(),
    totalPiasters: payment.totalPiasters.toString(),
    failureReason: payment.failureReason,
    retryAttempt: payment.retryAttempt,
    nextRetryAt: payment.nextRetryAt ? payment.nextRetryAt.toISOString() : null,
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
    ...(stateHistory !== undefined
      ? {
          stateHistory: stateHistory.map((entry) => ({
            id: entry.id,
            fromState: entry.fromState,
            toState: entry.toState,
            ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
            changedAt: entry.changedAt.toISOString(),
          })),
        }
      : {}),
  };
}

