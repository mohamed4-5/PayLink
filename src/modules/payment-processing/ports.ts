import type { PaymentStatus } from './payment-state-machine.js';

export const WALLET_PORT = Symbol('WALLET_PORT');
export const BILLER_GATEWAY_PORT = Symbol('BILLER_GATEWAY_PORT');
export const BILLER_CATALOG_PORT = Symbol('BILLER_CATALOG_PORT');
export const IDEMPOTENCY_PORT = Symbol('IDEMPOTENCY_PORT');
export const AUDIT_PORT = Symbol('AUDIT_PORT');
export const FRAUD_CHECK_PORT = Symbol('FRAUD_CHECK_PORT');
export const FEE_PORT = Symbol('FEE_PORT');
export const PAYMENT_REPOSITORY_PORT = Symbol('PAYMENT_REPOSITORY_PORT');
export const TRANSACTION_PORT = Symbol('TRANSACTION_PORT');
export const NOTIFICATION_PORT = Symbol('NOTIFICATION_PORT');
export const CLOCK_PORT = Symbol('CLOCK_PORT');
export const PAYMENT_CONFIG = Symbol('PAYMENT_CONFIG');

export interface TransactionContext {
  readonly txId: string;
}

/**
 * Lock acquisition contract for multi-resource transactions.
 *
 * Implementations MUST ALWAYS acquire `accountLockId` (e.g. `SELECT ... FROM wallets ... FOR UPDATE`)
 * BEFORE `referenceLockId` (e.g. `SELECT ... FROM payments ... FOR UPDATE`) to eliminate AB-BA
 * deadlocks across live flows, async callbacks, failed-payment refunds, and crash recovery.
 */
export interface TransactionOptions {
  readonly accountLockId?: string;
  readonly referenceLockId?: string;
}

export interface TransactionPort {
  runInTransaction<T>(
    options: TransactionOptions,
    work: (tx: TransactionContext) => Promise<T>,
  ): Promise<T>;
}

export interface ClockPort {
  now(): Date;
}

export interface PaymentProcessingConfig {
  readonly billerTimeoutMs: number;
  readonly idempotencyTtlMs: number;
  readonly retryDelaysMs: readonly number[];
  readonly stuckInitiatedThresholdMs: number;
  readonly stuckFundsHeldThresholdMs: number;
  readonly stuckSentToBillerThresholdMs: number;
  readonly recoveryBatchLimit: number;
}

export const DEFAULT_PAYMENT_PROCESSING_CONFIG: PaymentProcessingConfig = {
  billerTimeoutMs: 10_000,
  idempotencyTtlMs: 24 * 60 * 60 * 1000,
  retryDelaysMs: [60_000, 5 * 60_000, 15 * 60_000],
  stuckInitiatedThresholdMs: 30_000,
  stuckFundsHeldThresholdMs: 30_000,
  stuckSentToBillerThresholdMs: 30_000,
  recoveryBatchLimit: 100,
};

export interface WalletBalanceSnapshot {
  readonly accountId: string;
  readonly availablePiasters: bigint;
  readonly heldPiasters: bigint;
}

export interface WalletHoldRequest {
  readonly accountId: string;
  readonly paymentId: string;
  readonly reference: string;
  readonly totalPiasters: bigint;
}

export type HoldFundsResult =
  | {
      readonly ok: true;
      readonly ledgerGroupId: string;
      readonly snapshot: WalletBalanceSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason: 'INSUFFICIENT_FUNDS' | 'WALLET_NOT_FOUND';
      readonly availablePiasters: bigint;
    };

export interface WalletCaptureRequest {
  readonly customerAccountId: string;
  readonly billerCode: string;
  readonly paymentId: string;
  readonly reference: string;
  readonly amountPiasters: bigint;
  readonly feePiasters: bigint;
}

export interface WalletReleaseRequest {
  readonly customerAccountId: string;
  readonly paymentId: string;
  readonly reference: string;
  readonly totalPiasters: bigint;
  readonly reason: string;
}

export interface AgentCommissionRequest {
  readonly agentAccountId: string;
  readonly paymentId: string;
  readonly reference: string;
  readonly commissionPiasters: bigint;
}

/**
 * Wallet ledger operations port.
 *
 * Idempotency contract: ALL mutating methods (`holdFunds`, `captureHeldFunds`,
 * `releaseHeldFunds`, `creditAgentCommission`) MUST be idempotent per `paymentId`
 * within the wallet ledger so retries or race recoveries never double-hold,
 * double-capture, double-release, or pay agent commission twice.
 */
export interface WalletPort {
  getBalance(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<WalletBalanceSnapshot>;
  holdFunds(
    request: WalletHoldRequest,
    tx?: TransactionContext,
  ): Promise<HoldFundsResult>;
  captureHeldFunds(
    request: WalletCaptureRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }>;
  releaseHeldFunds(
    request: WalletReleaseRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }>;
  creditAgentCommission(
    request: AgentCommissionRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }>;
}

export interface BillerServiceCatalogEntry {
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly isActive: boolean;
  readonly requireExactAmount: boolean;
}

export interface BillerCatalogPort {
  findService(
    billerCode: string,
    serviceCode: string,
    tx?: TransactionContext,
  ): Promise<BillerServiceCatalogEntry | null>;
}

export type BillerStatus = 'PAID' | 'FAILED' | 'UNKNOWN';

export interface BillerInquiryRequest {
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly billFields: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface BillerInquiryResponse {
  readonly amountPiasters: bigint;
}

export interface BillerPayRequest {
  readonly reference: string;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly billFields: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface BillerQueryRequest {
  readonly reference: string;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly signal?: AbortSignal;
}

export interface BillerResponse {
  readonly status: BillerStatus;
  readonly billerReference?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface BillerGatewayPort {
  inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse>;
  pay(request: BillerPayRequest): Promise<BillerResponse>;
  queryStatus(request: BillerQueryRequest): Promise<BillerResponse>;
}

export type IdempotencyReservationResult =
  | { readonly status: 'RESERVED' }
  | { readonly status: 'REPLAY'; readonly paymentId: string }
  | { readonly status: 'IN_PROGRESS' }
  | { readonly status: 'CONFLICT'; readonly existingHash: string };

export interface IdempotencyPort {
  lookup(
    params: {
      readonly accountId: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly now: Date;
    },
    tx?: TransactionContext,
  ): Promise<Exclude<
    IdempotencyReservationResult,
    { readonly status: 'RESERVED' }
  > | null>;

  reserve(
    params: {
      readonly accountId: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly now: Date;
      readonly ttlMs: number;
    },
    tx?: TransactionContext,
  ): Promise<IdempotencyReservationResult>;

  attachPayment(
    params: {
      readonly accountId: string;
      readonly idempotencyKey: string;
      readonly paymentId: string;
    },
    tx?: TransactionContext,
  ): Promise<void>;

  releaseReservation(
    params: {
      readonly accountId: string;
      readonly idempotencyKey: string;
    },
    tx?: TransactionContext,
  ): Promise<void>;
}

export interface AuditEntryInput {
  readonly actorAccountId?: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly reason?: string;
  readonly metadata?: Record<string, unknown>;
  readonly createdAt?: Date;
}

export interface AuditPort {
  record(entry: AuditEntryInput, tx?: TransactionContext): Promise<void>;
}

export interface FraudCheckContext {
  readonly customerAccountId: string;
  readonly agentAccountId?: string | null;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly now: Date;
}

export interface FraudVerdict {
  readonly passed: boolean;
  readonly reason?: string;
  readonly ruleName?: string;
  readonly blockAccountUntil?: Date;
}

/**
 * Fraud / limit / velocity check port.
 *
 * Non-rollback commit contract: when `evaluate` rejects (`passed: false`), the
 * calling transaction MUST commit the `REJECTED` payment record, any account block
 * timestamp (`blockAccountUntil`), and audit entry rather than rolling back, so
 * velocity counters and audit trails accurately capture rejected attempts.
 */
export interface FraudCheckPort {
  evaluate(
    context: FraudCheckContext,
    tx?: TransactionContext,
  ): Promise<FraudVerdict>;
}

export interface FeeQuoteRequest {
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly hasAgent: boolean;
  readonly at: Date;
}

export interface FeeQuote {
  readonly amountPiasters: bigint;
  readonly feePiasters: bigint;
  readonly commissionPiasters: bigint;
  readonly totalPiasters: bigint;
}

export interface FeePort {
  quote(request: FeeQuoteRequest, tx?: TransactionContext): Promise<FeeQuote>;
}

export interface PaymentRecord {
  readonly id: string;
  readonly reference: string;
  readonly billerReference: string | null;
  readonly customerAccountId: string;
  readonly agentAccountId: string | null;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly billFields: Record<string, unknown>;
  readonly state: PaymentStatus;
  readonly amountPiasters: bigint;
  readonly feePiasters: bigint;
  readonly commissionPiasters: bigint;
  readonly totalPiasters: bigint;
  readonly failureReason: string | null;
  readonly retryAttempt: number;
  readonly nextRetryAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PaymentStateChangeRecord {
  readonly id: string;
  readonly paymentId: string;
  readonly fromState: PaymentStatus | null;
  readonly toState: PaymentStatus;
  readonly reason?: string;
  readonly changedAt: Date;
}

export interface UpdatePaymentTransitionInput {
  readonly paymentId: string;
  readonly expectedFromState: PaymentStatus;
  readonly nextState: PaymentStatus;
  readonly reason?: string;
  readonly billerReference?: string | null;
  readonly failureReason?: string | null;
  readonly retryAttempt?: number;
  readonly nextRetryAt?: Date | null;
  readonly updatedAt: Date;
}

export interface ScheduleUnknownRetryInput {
  readonly paymentId: string;
  readonly retryAttempt: number;
  readonly nextRetryAt: Date | null;
  readonly updatedAt: Date;
}

export interface PaymentRepositoryPort {
  create(
    payment: PaymentRecord,
    initialReason?: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord>;
  findById(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord | null>;
  findByReference(
    reference: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord | null>;
  updateTransition(
    input: UpdatePaymentTransitionInput,
    tx?: TransactionContext,
  ): Promise<PaymentRecord>;
  /**
   * Updates `retryAttempt`, `nextRetryAt`, and `updatedAt` on an `UNKNOWN` payment
   * without writing a redundant `UNKNOWN -> UNKNOWN` entry to `payment_state_changes`.
   */
  scheduleNextUnknownRetry(
    input: ScheduleUnknownRetryInput,
    tx?: TransactionContext,
  ): Promise<PaymentRecord>;
  getStateHistory(
    paymentId: string,
  ): Promise<readonly PaymentStateChangeRecord[]>;
  /**
   * PostgreSQL implementations should query `ORDER BY updated_at ASC LIMIT $limit`
   * with `FOR UPDATE SKIP LOCKED` to distribute recovery safely across workers.
   */
  findStuckPayments(
    state:
      | PaymentStatus.Initiated
      | PaymentStatus.FundsHeld
      | PaymentStatus.SentToBiller,
    updatedBefore: Date,
    limit?: number,
  ): Promise<readonly PaymentRecord[]>;
  /**
   * PostgreSQL implementations should query `ORDER BY next_retry_at ASC LIMIT $limit`
   * with `FOR UPDATE SKIP LOCKED` so workers do not retry the same payment concurrently.
   */
  findDueUnknownRetries(
    asOf: Date,
    limit?: number,
  ): Promise<readonly PaymentRecord[]>;
}

export interface PaymentNotificationEvent {
  readonly paymentId: string;
  readonly reference: string;
  readonly recipientAccountId: string;
  readonly type: 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  readonly amountPiasters: bigint;
  readonly totalPiasters: bigint;
  readonly reason?: string;
  readonly occurredAt: Date;
}

export interface NotificationPort {
  notify(event: PaymentNotificationEvent): Promise<void>;
}

export class IdempotencyConflictError extends Error {
  readonly accountId: string;
  readonly idempotencyKey: string;

  constructor(accountId: string, idempotencyKey: string, message?: string) {
    super(
      message ??
        `Idempotency conflict for account ${accountId} and key ${idempotencyKey}: payload mismatch`,
    );
    this.name = 'IdempotencyConflictError';
    this.accountId = accountId;
    this.idempotencyKey = idempotencyKey;
  }
}

export class IdempotencyInProgressError extends Error {
  readonly accountId: string;
  readonly idempotencyKey: string;

  constructor(accountId: string, idempotencyKey: string) {
    super(
      `Idempotent request already in progress for account ${accountId} and key ${idempotencyKey}`,
    );
    this.name = 'IdempotencyInProgressError';
    this.accountId = accountId;
    this.idempotencyKey = idempotencyKey;
  }
}

export class InvalidPaymentRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPaymentRequestError';
  }
}

export class InvalidPaymentAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPaymentAmountError';
  }
}

export class PaymentNotFoundError extends Error {
  constructor(identifier: string) {
    super(`Payment not found: ${identifier}`);
    this.name = 'PaymentNotFoundError';
  }
}
