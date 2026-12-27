import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  IllegalStateTransitionError,
  PaymentEvent,
  PaymentStateMachine,
  PaymentStatus,
} from './payment-state-machine.js';
import {
  AUDIT_PORT,
  BILLER_CATALOG_PORT,
  BILLER_GATEWAY_PORT,
  CLOCK_PORT,
  DEFAULT_PAYMENT_PROCESSING_CONFIG,
  FEE_PORT,
  FRAUD_CHECK_PORT,
  IDEMPOTENCY_PORT,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InvalidPaymentAmountError,
  InvalidPaymentRequestError,
  NOTIFICATION_PORT,
  PAYMENT_CONFIG,
  PAYMENT_REPOSITORY_PORT,
  PaymentNotFoundError,
  TRANSACTION_PORT,
  WALLET_PORT,
} from './ports.js';
import type {
  AuditEntryInput,
  AuditPort,
  BillerCatalogPort,
  BillerGatewayPort,
  BillerResponse,
  BillerStatus,
  ClockPort,
  FeePort,
  FraudCheckPort,
  IdempotencyPort,
  NotificationPort,
  PaymentProcessingConfig,
  PaymentRecord,
  PaymentRepositoryPort,
  TransactionContext,
  TransactionPort,
  WalletPort,
} from './ports.js';

export interface ProcessPaymentCommand {
  readonly customerAccountId: string;
  readonly agentAccountId?: string | null;
  readonly idempotencyKey: string;
  readonly billerCode: string;
  readonly serviceCode: string;
  readonly amountPiasters: bigint;
  readonly billFields: Record<string, unknown>;
}

export interface ProcessPaymentResult {
  readonly payment: PaymentRecord;
  readonly replayed: boolean;
}

export interface BillerCallbackCommand {
  readonly reference: string;
  readonly billerCode: string;
  readonly status: BillerStatus;
  readonly billerReference?: string;
  readonly errorCode?: string;
  readonly reason?: string;
}

export interface CallbackHandlingResult {
  readonly outcome: 'APPLIED' | 'IGNORED_DUPLICATE';
  readonly payment: PaymentRecord;
}

export type ResolutionSource = 'LIVE' | 'CALLBACK' | 'RECOVERY';

interface OutcomeResolution {
  readonly payment: PaymentRecord;
  readonly outcome:
    'APPLIED' | 'IGNORED_DUPLICATE' | 'ALREADY_RESOLVED' | 'STILL_UNKNOWN';
  readonly notifyType?: 'COMPLETED' | 'FAILED';
  readonly failureReason?: string;
}

type InquiryOutcome =
  | { readonly ok: true; readonly amountPiasters: bigint }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly auditAction: string;
    };

const SYSTEM_CLOCK: ClockPort = {
  now: () => new Date(),
};

@Injectable()
export class PaymentOrchestrator {
  private readonly logger = new Logger(PaymentOrchestrator.name);
  private readonly config: PaymentProcessingConfig;
  private readonly clock: ClockPort;
  private readonly idempotencyWaitQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly stateMachine: PaymentStateMachine,
    @Inject(WALLET_PORT) private readonly wallet: WalletPort,
    @Inject(BILLER_GATEWAY_PORT)
    private readonly billerGateway: BillerGatewayPort,
    @Inject(BILLER_CATALOG_PORT)
    private readonly billerCatalog: BillerCatalogPort,
    @Inject(IDEMPOTENCY_PORT) private readonly idempotency: IdempotencyPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(FRAUD_CHECK_PORT) private readonly fraudCheck: FraudCheckPort,
    @Inject(FEE_PORT) private readonly feeService: FeePort,
    @Inject(PAYMENT_REPOSITORY_PORT)
    private readonly paymentRepo: PaymentRepositoryPort,
    @Inject(TRANSACTION_PORT) private readonly txManager: TransactionPort,
    @Optional()
    @Inject(NOTIFICATION_PORT)
    private readonly notification?: NotificationPort,
    @Optional() @Inject(CLOCK_PORT) clock?: ClockPort,
    @Optional()
    @Inject(PAYMENT_CONFIG)
    config?: Partial<PaymentProcessingConfig>,
  ) {
    this.clock = clock ?? SYSTEM_CLOCK;
    this.config = {
      ...DEFAULT_PAYMENT_PROCESSING_CONFIG,
      ...config,
    };
  }

  async processPayment(
    rawCommand: ProcessPaymentCommand,
  ): Promise<ProcessPaymentResult> {
    const command = this.validateAndNormalizeCommand(rawCommand);
    const requestHash = this.hashPayload(command);
    const idemScopeKey = `${command.customerAccountId}::${command.idempotencyKey}`;

    return this.withIdempotencyQueue(idemScopeKey, async () => {
      const fastCheck = await this.idempotency.lookup({
        accountId: command.customerAccountId,
        idempotencyKey: command.idempotencyKey,
        requestHash,
        now: this.clock.now(),
      });

      if (fastCheck?.status === 'CONFLICT') {
        throw new IdempotencyConflictError(
          command.customerAccountId,
          command.idempotencyKey,
        );
      }
      if (fastCheck?.status === 'IN_PROGRESS') {
        throw new IdempotencyInProgressError(
          command.customerAccountId,
          command.idempotencyKey,
        );
      }
      if (fastCheck?.status === 'REPLAY') {
        return this.serveReplay(command, fastCheck.paymentId);
      }

      const preCatalog = await this.billerCatalog.findService(
        command.billerCode,
        command.serviceCode,
      );
      let preInquiryOutcome: InquiryOutcome | null = null;
      if (preCatalog?.isActive && preCatalog.requireExactAmount) {
        preInquiryOutcome = await this.inquireBillAmount(command);
      }

      const txStartTime = this.clock.now();
      const paymentId = randomUUID();
      const reference = `PAY-${txStartTime.getTime()}-${randomUUID()}`;

      const preDispatch = await this.txManager.runInTransaction(
        {
          accountLockId: command.customerAccountId,
          referenceLockId: reference,
        },
        async (
          tx,
        ): Promise<
          | { readonly kind: 'REPLAY'; readonly payment: PaymentRecord }
          | { readonly kind: 'REJECTED'; readonly payment: PaymentRecord }
          | { readonly kind: 'HELD'; readonly payment: PaymentRecord }
        > => {
          const now = this.clock.now();
          const reservation = await this.idempotency.reserve(
            {
              accountId: command.customerAccountId,
              idempotencyKey: command.idempotencyKey,
              requestHash,
              now,
              ttlMs: this.config.idempotencyTtlMs,
            },
            tx,
          );

          if (reservation.status === 'CONFLICT') {
            throw new IdempotencyConflictError(
              command.customerAccountId,
              command.idempotencyKey,
            );
          }
          if (reservation.status === 'IN_PROGRESS') {
            throw new IdempotencyInProgressError(
              command.customerAccountId,
              command.idempotencyKey,
            );
          }
          if (reservation.status === 'REPLAY') {
            const existing = await this.paymentRepo.findById(
              reservation.paymentId,
              tx,
            );
            if (!existing) {
              throw new PaymentNotFoundError(reservation.paymentId);
            }
            await this.audit.record(
              {
                actorAccountId:
                  command.agentAccountId ?? command.customerAccountId,
                action: 'IDEMPOTENT_REPLAY_SERVED',
                targetType: 'PAYMENT',
                targetId: existing.id,
                reason: `Replayed idempotency key ${command.idempotencyKey}`,
                createdAt: now,
              },
              tx,
            );
            return { kind: 'REPLAY', payment: existing };
          }

          const catalogEntry = await this.billerCatalog.findService(
            command.billerCode,
            command.serviceCode,
            tx,
          );
          const quote = await this.feeService.quote(
            {
              billerCode: command.billerCode,
              serviceCode: command.serviceCode,
              amountPiasters: command.amountPiasters,
              hasAgent: Boolean(command.agentAccountId),
              at: now,
            },
            tx,
          );
          this.assertValidQuote(command.amountPiasters, quote);

          const initiated = await this.paymentRepo.create(
            {
              id: paymentId,
              reference,
              billerReference: null,
              customerAccountId: command.customerAccountId,
              agentAccountId: command.agentAccountId ?? null,
              billerCode: command.billerCode,
              serviceCode: command.serviceCode,
              billFields: { ...command.billFields },
              state: PaymentStatus.Initiated,
              amountPiasters: quote.amountPiasters,
              feePiasters: quote.feePiasters,
              commissionPiasters: quote.commissionPiasters,
              totalPiasters: quote.totalPiasters,
              failureReason: null,
              retryAttempt: 0,
              nextRetryAt: null,
              createdAt: now,
              updatedAt: now,
            },
            'Payment initiated',
            tx,
          );

          await this.idempotency.attachPayment(
            {
              accountId: command.customerAccountId,
              idempotencyKey: command.idempotencyKey,
              paymentId: initiated.id,
            },
            tx,
          );

          if (!catalogEntry || !catalogEntry.isActive) {
            const rejected = await this.rejectPaymentInTx(
              initiated,
              'biller unavailable',
              'PAYMENT_REJECTED_BILLER_UNAVAILABLE',
              now,
              tx,
            );
            return { kind: 'REJECTED', payment: rejected };
          }

          const verdict = await this.fraudCheck.evaluate(
            {
              customerAccountId: initiated.customerAccountId,
              agentAccountId: initiated.agentAccountId,
              billerCode: initiated.billerCode,
              serviceCode: initiated.serviceCode,
              amountPiasters: initiated.amountPiasters,
              now,
            },
            tx,
          );

          if (!verdict.passed) {
            const rejected = await this.rejectPaymentInTx(
              initiated,
              verdict.reason ?? 'Rejected by fraud policy',
              'PAYMENT_REJECTED_BY_FRAUD',
              now,
              tx,
              {
                ruleName: verdict.ruleName ?? null,
                blockAccountUntil:
                  verdict.blockAccountUntil?.toISOString() ?? null,
              },
            );
            return { kind: 'REJECTED', payment: rejected };
          }

          if (catalogEntry.requireExactAmount) {
            if (!preInquiryOutcome) {
              const rejected = await this.rejectPaymentInTx(
                initiated,
                'biller unavailable',
                'PAYMENT_REJECTED_BILLER_INQUIRY_UNAVAILABLE',
                now,
                tx,
              );
              return { kind: 'REJECTED', payment: rejected };
            }
            if (!preInquiryOutcome.ok) {
              const rejected = await this.rejectPaymentInTx(
                initiated,
                preInquiryOutcome.reason,
                preInquiryOutcome.auditAction,
                now,
                tx,
              );
              return { kind: 'REJECTED', payment: rejected };
            }
            if (preInquiryOutcome.amountPiasters !== initiated.amountPiasters) {
              const rejected = await this.rejectPaymentInTx(
                initiated,
                'amount must equal bill',
                'PAYMENT_REJECTED_BILL_AMOUNT_MISMATCH',
                now,
                tx,
                {
                  expectedAmountPiasters:
                    preInquiryOutcome.amountPiasters.toString(),
                  requestedAmountPiasters: initiated.amountPiasters.toString(),
                },
              );
              return { kind: 'REJECTED', payment: rejected };
            }
          }

          const holdResult = await this.wallet.holdFunds(
            {
              accountId: initiated.customerAccountId,
              paymentId: initiated.id,
              reference: initiated.reference,
              totalPiasters: initiated.totalPiasters,
            },
            tx,
          );

          if (!holdResult.ok) {
            const rejected = await this.rejectPaymentInTx(
              initiated,
              `Wallet hold rejected: ${holdResult.reason}`,
              'PAYMENT_REJECTED_INSUFFICIENT_FUNDS',
              now,
              tx,
            );
            return { kind: 'REJECTED', payment: rejected };
          }

          const heldState = this.stateMachine.applyEvent(
            initiated.state,
            PaymentEvent.ChecksPassed,
            initiated.id,
          );
          const heldPayment = await this.paymentRepo.updateTransition(
            {
              paymentId: initiated.id,
              expectedFromState: initiated.state,
              nextState: heldState,
              reason: `Funds held (${initiated.totalPiasters.toString()} piasters)`,
              updatedAt: now,
            },
            tx,
          );

          await this.audit.record(
            {
              actorAccountId:
                initiated.agentAccountId ?? initiated.customerAccountId,
              action: 'PAYMENT_FUNDS_HELD',
              targetType: 'PAYMENT',
              targetId: initiated.id,
              reason: `Held ${initiated.totalPiasters.toString()} piasters`,
              createdAt: now,
            },
            tx,
          );

          return { kind: 'HELD', payment: heldPayment };
        },
      );

      if (preDispatch.kind === 'REPLAY') {
        return { payment: preDispatch.payment, replayed: true };
      }
      if (preDispatch.kind === 'REJECTED') {
        return { payment: preDispatch.payment, replayed: false };
      }

      const finalPayment = await this.dispatchHeldPaymentToBiller(
        preDispatch.payment.id,
        preDispatch.payment.reference,
        'LIVE',
      );
      return { payment: finalPayment, replayed: false };
    });
  }

  async resumeStuckFundsHeld(
    paymentId: string,
    asOf?: Date,
  ): Promise<PaymentRecord> {
    const existing = await this.paymentRepo.findById(paymentId);
    if (!existing) {
      throw new PaymentNotFoundError(paymentId);
    }
    if (existing.state !== PaymentStatus.FundsHeld) {
      await this.recordIllegalTransitionAudit(
        existing.id,
        existing.state,
        PaymentStatus.SentToBiller,
        'RECOVERY_RESUME_FUNDS_HELD',
        asOf,
      );
      throw new IllegalStateTransitionError({
        fromState: existing.state,
        toState: PaymentStatus.SentToBiller,
        paymentId: existing.id,
      });
    }

    await this.recordAuditSafely({
      actorAccountId: null,
      action: 'RECOVERY_RESUMING_FUNDS_HELD',
      targetType: 'PAYMENT',
      targetId: existing.id,
      reason: `Resending stuck FundsHeld payment with reference ${existing.reference}`,
      createdAt: asOf ?? this.clock.now(),
    });

    return this.dispatchHeldPaymentToBiller(
      existing.id,
      existing.reference,
      'RECOVERY',
      asOf,
    );
  }

  async queryAndResolvePayment(
    paymentId: string,
    asOf?: Date,
  ): Promise<PaymentRecord> {
    const existing = await this.paymentRepo.findById(paymentId);
    if (!existing) {
      throw new PaymentNotFoundError(paymentId);
    }
    if (
      existing.state !== PaymentStatus.SentToBiller &&
      existing.state !== PaymentStatus.Unknown
    ) {
      if (this.stateMachine.isFinal(existing.state)) {
        return existing;
      }
      await this.recordIllegalTransitionAudit(
        existing.id,
        existing.state,
        PaymentStatus.Unknown,
        'RECOVERY_QUERY_STATUS',
        asOf,
      );
      throw new IllegalStateTransitionError({
        fromState: existing.state,
        toState: null,
        paymentId: existing.id,
        message: `Cannot query biller status for payment ${existing.id} in state ${existing.state}`,
      });
    }

    let response: BillerResponse;
    try {
      const billerCall = await this.callWithTimeout(
        this.config.billerTimeoutMs,
        (signal) =>
          this.billerGateway.queryStatus({
            reference: existing.reference,
            billerCode: existing.billerCode,
            serviceCode: existing.serviceCode,
            signal,
          }),
      );
      response = billerCall.timedOut
        ? { status: 'UNKNOWN', message: 'Biller status query timed out' }
        : billerCall.value;
    } catch (error) {
      response = {
        status: 'UNKNOWN',
        message:
          error instanceof Error
            ? `Biller status query transport error: ${error.message}`
            : 'Biller status query transport error',
      };
    }

    const resolution = await this.resolveBillerOutcome(
      existing.reference,
      response,
      'RECOVERY',
      asOf,
    );
    await this.emitNotificationIfNeeded(resolution, asOf);
    return resolution.payment;
  }

  async rejectStrandedInitiated(
    paymentId: string,
    asOf?: Date,
  ): Promise<PaymentRecord> {
    const lookup = await this.paymentRepo.findById(paymentId);
    if (!lookup) {
      throw new PaymentNotFoundError(paymentId);
    }
    return this.txManager.runInTransaction(
      {
        accountLockId: lookup.customerAccountId,
        referenceLockId: lookup.reference,
      },
      async (tx) => {
        const current = await this.paymentRepo.findById(paymentId, tx);
        if (!current) {
          throw new PaymentNotFoundError(paymentId);
        }
        if (current.state !== PaymentStatus.Initiated) {
          return current;
        }
        const now = asOf ?? this.clock.now();
        return this.rejectPaymentInTx(
          current,
          'Stranded Initiated payment recovered as Rejected',
          'RECOVERY_STRANDED_INITIATED_REJECTED',
          now,
          tx,
        );
      },
    );
  }

  /**
   * Applies a result learned from a settlement file (reconciliation). Used for
   * Unknown payments that the biller confirms, or that the file shows were
   * never received once the retries are exhausted (brief section 2.5).
   */
  async resolveFromReconciliation(
    reference: string,
    status: 'PAID' | 'FAILED',
    billerReference?: string,
  ): Promise<PaymentRecord> {
    const resolution = await this.resolveBillerOutcome(
      reference,
      {
        status,
        ...(billerReference ? { billerReference } : {}),
        message:
          status === 'PAID'
            ? 'Confirmed by settlement file'
            : 'Biller has no record of this payment (reconciliation)',
      },
      'RECOVERY',
    );
    await this.emitNotificationIfNeeded(resolution);
    return resolution.payment;
  }

  async handleBillerCallback(
    rawCallback: BillerCallbackCommand,
  ): Promise<CallbackHandlingResult> {
    const callback: BillerCallbackCommand = {
      ...rawCallback,
      reference: rawCallback.reference.trim(),
      billerCode: rawCallback.billerCode.trim(),
    };
    const lookup = await this.paymentRepo.findByReference(callback.reference);
    if (!lookup) {
      await this.recordAuditSafely({
        actorAccountId: null,
        action: 'ORPHAN_BILLER_CALLBACK_IGNORED',
        targetType: 'PAYMENT_REFERENCE',
        targetId: callback.reference,
        reason: `Callback received for unknown reference ${callback.reference}`,
        metadata: {
          billerCode: callback.billerCode,
          status: callback.status,
        },
        createdAt: this.clock.now(),
      });
      throw new PaymentNotFoundError(callback.reference);
    }

    if (lookup.billerCode !== callback.billerCode) {
      await this.recordAuditSafely({
        actorAccountId: null,
        action: 'BILLER_CALLBACK_MISMATCH_REJECTED',
        targetType: 'PAYMENT',
        targetId: lookup.id,
        reason: `Callback biller ${callback.billerCode} does not match ${lookup.billerCode}`,
        createdAt: this.clock.now(),
      });
      throw new IllegalStateTransitionError({
        fromState: lookup.state,
        toState: null,
        paymentId: lookup.id,
        message: `Callback biller mismatch for payment ${lookup.id}`,
      });
    }

    const resolution = await this.resolveBillerOutcome(
      lookup.reference,
      {
        status: callback.status,
        billerReference: callback.billerReference,
        errorCode: callback.errorCode,
        message: callback.reason,
      },
      'CALLBACK',
    );

    await this.emitNotificationIfNeeded(resolution);

    return {
      outcome:
        resolution.outcome === 'IGNORED_DUPLICATE'
          ? 'IGNORED_DUPLICATE'
          : 'APPLIED',
      payment: resolution.payment,
    };
  }

  async refundFailedPayment(
    paymentId: string,
    reason: string,
    actorAccountId?: string | null,
    asOf?: Date,
  ): Promise<PaymentRecord> {
    const lookup = await this.paymentRepo.findById(paymentId);
    if (!lookup) {
      throw new PaymentNotFoundError(paymentId);
    }

    try {
      const txOutcome = await this.txManager.runInTransaction(
        {
          accountLockId: lookup.customerAccountId,
          referenceLockId: lookup.reference,
        },
        async (
          tx,
        ): Promise<{ payment: PaymentRecord; shouldNotify: boolean }> => {
          const current = await this.paymentRepo.findById(paymentId, tx);
          if (!current) {
            throw new PaymentNotFoundError(paymentId);
          }

          const now = asOf ?? this.clock.now();
          if (current.state === PaymentStatus.Refunded) {
            await this.audit.record(
              {
                actorAccountId: actorAccountId ?? null,
                action: 'FAILED_PAYMENT_REFUND_IDEMPOTENT_HIT',
                targetType: 'PAYMENT',
                targetId: current.id,
                reason:
                  'Payment is already Refunded; skipping duplicate release',
                createdAt: now,
              },
              tx,
            );
            return { payment: current, shouldNotify: false };
          }

          const nextState = this.stateMachine.transition(
            current.state,
            PaymentStatus.Refunded,
            current.id,
          );

          await this.wallet.releaseHeldFunds(
            {
              customerAccountId: current.customerAccountId,
              paymentId: current.id,
              reference: current.reference,
              totalPiasters: current.totalPiasters,
              reason,
            },
            tx,
          );

          const updated = await this.paymentRepo.updateTransition(
            {
              paymentId: current.id,
              expectedFromState: current.state,
              nextState,
              billerReference: current.billerReference,
              reason,
              nextRetryAt: null,
              updatedAt: now,
            },
            tx,
          );

          await this.audit.record(
            {
              actorAccountId: actorAccountId ?? null,
              action: 'FAILED_PAYMENT_REFUNDED',
              targetType: 'PAYMENT',
              targetId: current.id,
              reason,
              createdAt: now,
            },
            tx,
          );

          return { payment: updated, shouldNotify: true };
        },
      );

      if (txOutcome.shouldNotify) {
        await this.safeNotify({
          paymentId: txOutcome.payment.id,
          reference: txOutcome.payment.reference,
          recipientAccountId: txOutcome.payment.customerAccountId,
          type: 'FAILED',
          amountPiasters: txOutcome.payment.amountPiasters,
          totalPiasters: txOutcome.payment.totalPiasters,
          reason,
          occurredAt: asOf ?? this.clock.now(),
        });
      }

      return txOutcome.payment;
    } catch (error) {
      if (error instanceof IllegalStateTransitionError) {
        await this.recordIllegalTransitionAudit(
          lookup.id,
          error.fromState,
          error.toState,
          `REFUND_ATTEMPT: ${reason}`,
          asOf,
          actorAccountId,
        );
      }
      throw error;
    }
  }

  private async serveReplay(
    command: ProcessPaymentCommand,
    paymentId: string,
  ): Promise<ProcessPaymentResult> {
    const existing = await this.paymentRepo.findById(paymentId);
    if (!existing) {
      throw new PaymentNotFoundError(paymentId);
    }
    await this.recordAuditSafely({
      actorAccountId: command.agentAccountId ?? command.customerAccountId,
      action: 'IDEMPOTENT_REPLAY_SERVED',
      targetType: 'PAYMENT',
      targetId: existing.id,
      reason: `Replayed idempotency key ${command.idempotencyKey}`,
      createdAt: this.clock.now(),
    });
    return { payment: existing, replayed: true };
  }

  private async inquireBillAmount(
    command: ProcessPaymentCommand,
  ): Promise<InquiryOutcome> {
    try {
      const inquiryCall = await this.callWithTimeout(
        this.config.billerTimeoutMs,
        (signal) =>
          this.billerGateway.inquire({
            billerCode: command.billerCode,
            serviceCode: command.serviceCode,
            billFields: command.billFields,
            signal,
          }),
      );
      if (inquiryCall.timedOut) {
        return {
          ok: false,
          reason: 'Biller inquiry timed out',
          auditAction: 'PAYMENT_REJECTED_BILLER_INQUIRY_TIMEOUT',
        };
      }
      return { ok: true, amountPiasters: inquiryCall.value.amountPiasters };
    } catch (error) {
      return {
        ok: false,
        reason:
          error instanceof Error
            ? `Biller inquiry failed: ${error.message}`
            : 'Biller inquiry failed',
        auditAction: 'PAYMENT_REJECTED_BILLER_INQUIRY_FAILED',
      };
    }
  }

  private async rejectPaymentInTx(
    current: PaymentRecord,
    reason: string,
    auditAction: string,
    now: Date,
    tx: TransactionContext,
    metadata?: Record<string, unknown>,
  ): Promise<PaymentRecord> {
    const nextState = this.stateMachine.applyEvent(
      current.state,
      PaymentEvent.ChecksFailed,
      current.id,
    );
    const updated = await this.paymentRepo.updateTransition(
      {
        paymentId: current.id,
        expectedFromState: current.state,
        nextState,
        reason,
        failureReason: reason,
        updatedAt: now,
      },
      tx,
    );
    await this.audit.record(
      {
        actorAccountId: current.agentAccountId ?? current.customerAccountId,
        action: auditAction,
        targetType: 'PAYMENT',
        targetId: current.id,
        reason,
        metadata,
        createdAt: now,
      },
      tx,
    );
    return updated;
  }

  private validateAndNormalizeCommand(
    command: ProcessPaymentCommand,
  ): ProcessPaymentCommand {
    const customerAccountId =
      typeof command.customerAccountId === 'string'
        ? command.customerAccountId.trim()
        : '';
    const idempotencyKey =
      typeof command.idempotencyKey === 'string'
        ? command.idempotencyKey.trim()
        : '';
    const billerCode =
      typeof command.billerCode === 'string' ? command.billerCode.trim() : '';
    const serviceCode =
      typeof command.serviceCode === 'string' ? command.serviceCode.trim() : '';

    if (!customerAccountId) {
      throw new InvalidPaymentRequestError('customerAccountId is required');
    }
    if (!idempotencyKey) {
      throw new InvalidPaymentRequestError('idempotencyKey is required');
    }
    if (!billerCode) {
      throw new InvalidPaymentRequestError('billerCode is required');
    }
    if (!serviceCode) {
      throw new InvalidPaymentRequestError('serviceCode is required');
    }

    let agentAccountId: string | null = null;
    if (
      command.agentAccountId !== undefined &&
      command.agentAccountId !== null
    ) {
      if (typeof command.agentAccountId !== 'string') {
        throw new InvalidPaymentRequestError('agentAccountId must be a string');
      }
      const trimmedAgent = command.agentAccountId.trim();
      if (!trimmedAgent) {
        throw new InvalidPaymentRequestError(
          'agentAccountId must not be blank when provided',
        );
      }
      agentAccountId = trimmedAgent;
    }

    if (
      command.billFields === null ||
      typeof command.billFields !== 'object' ||
      Array.isArray(command.billFields)
    ) {
      throw new InvalidPaymentRequestError('billFields must be a plain object');
    }

    if (typeof command.amountPiasters !== 'bigint') {
      throw new InvalidPaymentAmountError(
        'amountPiasters must be a bigint integer piaster value; floating-point numbers are forbidden',
      );
    }
    if (command.amountPiasters <= 0n) {
      throw new InvalidPaymentAmountError(
        'amountPiasters must be strictly greater than 0n',
      );
    }

    return {
      customerAccountId,
      agentAccountId,
      idempotencyKey,
      billerCode,
      serviceCode,
      amountPiasters: command.amountPiasters,
      billFields: command.billFields,
    };
  }

  private hashPayload(command: ProcessPaymentCommand): string {
    const normalized = this.canonicalSerialize({
      customerAccountId: command.customerAccountId,
      agentAccountId: command.agentAccountId ?? null,
      billerCode: command.billerCode,
      serviceCode: command.serviceCode,
      amountPiasters: command.amountPiasters,
      billFields: command.billFields,
    });
    return createHash('sha256').update(normalized).digest('hex');
  }

  private canonicalSerialize(value: unknown): string {
    if (typeof value === 'bigint') {
      return JSON.stringify(`${value.toString()}n`);
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new InvalidPaymentRequestError(
          'Non-finite numeric value is not permitted in payment payload',
        );
      }
      return JSON.stringify(value);
    }
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new InvalidPaymentRequestError(
          'Invalid Date is not permitted in payment payload',
        );
      }
      return JSON.stringify(value.toISOString());
    }
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return `[${value
        .map((item) =>
          item === undefined ? 'null' : this.canonicalSerialize(item),
        )
        .join(',')}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${this.canonicalSerialize(v)}`)
      .join(',')}}`;
  }

  private async withIdempotencyQueue<T>(
    scopeKey: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.idempotencyWaitQueues.get(scopeKey);
    let releaseCurrent!: () => void;
    const currentPromise = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = (previous ?? Promise.resolve()).then(() => currentPromise);
    this.idempotencyWaitQueues.set(scopeKey, tail);

    if (previous) {
      await previous;
    }

    try {
      return await work();
    } finally {
      releaseCurrent();
      if (this.idempotencyWaitQueues.get(scopeKey) === tail) {
        this.idempotencyWaitQueues.delete(scopeKey);
      }
    }
  }

  private assertValidQuote(
    amountPiasters: bigint,
    quote: {
      readonly amountPiasters: bigint;
      readonly feePiasters: bigint;
      readonly commissionPiasters: bigint;
      readonly totalPiasters: bigint;
    },
  ): void {
    if (
      typeof quote.feePiasters !== 'bigint' ||
      typeof quote.commissionPiasters !== 'bigint' ||
      typeof quote.totalPiasters !== 'bigint'
    ) {
      throw new InvalidPaymentAmountError(
        'Fee quote amounts must all be bigint piasters',
      );
    }
    if (quote.feePiasters < 0n || quote.commissionPiasters < 0n) {
      throw new InvalidPaymentAmountError(
        'Fee and commission cannot be negative',
      );
    }
    if (
      quote.amountPiasters !== amountPiasters ||
      quote.totalPiasters !== amountPiasters + quote.feePiasters
    ) {
      throw new InvalidPaymentAmountError(
        'Fee quote totalPiasters must equal amountPiasters + feePiasters',
      );
    }
  }

  private async dispatchHeldPaymentToBiller(
    paymentId: string,
    reference: string,
    source: 'LIVE' | 'RECOVERY',
    asOf?: Date,
  ): Promise<PaymentRecord> {
    const sentPayment = await this.txManager.runInTransaction(
      { referenceLockId: reference },
      async (tx) => {
        const current = await this.paymentRepo.findById(paymentId, tx);
        if (!current) {
          throw new PaymentNotFoundError(paymentId);
        }
        const nextState = this.stateMachine.applyEvent(
          current.state,
          PaymentEvent.Sent,
          current.id,
        );
        const now = asOf ?? this.clock.now();
        const updated = await this.paymentRepo.updateTransition(
          {
            paymentId: current.id,
            expectedFromState: current.state,
            nextState,
            reason: `Sent to biller ${current.billerCode} (${source})`,
            updatedAt: now,
          },
          tx,
        );
        await this.audit.record(
          {
            actorAccountId: null,
            action: 'PAYMENT_SENT_TO_BILLER',
            targetType: 'PAYMENT',
            targetId: current.id,
            reason: `Reference ${current.reference} dispatched (${source})`,
            createdAt: now,
          },
          tx,
        );
        return updated;
      },
    );

    let response: BillerResponse;
    try {
      const billerCall = await this.callWithTimeout(
        this.config.billerTimeoutMs,
        (signal) =>
          this.billerGateway.pay({
            reference: sentPayment.reference,
            billerCode: sentPayment.billerCode,
            serviceCode: sentPayment.serviceCode,
            amountPiasters: sentPayment.amountPiasters,
            billFields: sentPayment.billFields,
            signal,
          }),
      );
      response = billerCall.timedOut
        ? {
            status: 'UNKNOWN',
            message: `Biller call timed out after ${this.config.billerTimeoutMs}ms`,
          }
        : billerCall.value;
    } catch (error) {
      response = {
        status: 'UNKNOWN',
        message:
          error instanceof Error
            ? `Biller transport error: ${error.message}`
            : 'Biller transport error',
      };
    }

    const resolution = await this.resolveBillerOutcome(
      sentPayment.reference,
      response,
      source,
      asOf,
    );
    await this.emitNotificationIfNeeded(resolution, asOf);
    return resolution.payment;
  }

  private async resolveBillerOutcome(
    reference: string,
    response: BillerResponse,
    source: ResolutionSource,
    asOf?: Date,
  ): Promise<OutcomeResolution> {
    const preLookup = await this.paymentRepo.findByReference(reference);
    if (!preLookup) {
      throw new PaymentNotFoundError(reference);
    }

    try {
      return await this.txManager.runInTransaction(
        {
          accountLockId: preLookup.customerAccountId,
          referenceLockId: preLookup.reference,
        },
        async (tx) => {
          const current = await this.paymentRepo.findByReference(reference, tx);
          if (!current) {
            throw new PaymentNotFoundError(reference);
          }

          const now = asOf ?? this.clock.now();
          if (response.status === 'PAID') {
            return this.applyPaidOutcome(current, response, source, now, tx);
          }
          if (response.status === 'FAILED') {
            return this.applyFailedOutcome(current, response, source, now, tx);
          }
          return this.applyUnknownOutcome(current, response, source, now, tx);
        },
      );
    } catch (error) {
      if (error instanceof IllegalStateTransitionError) {
        if (
          error.fromState === PaymentStatus.Refunded &&
          response.status === 'PAID' &&
          source === 'CALLBACK'
        ) {
          await this.recordAuditSafely({
            actorAccountId: null,
            action: 'RECONCILIATION_REQUIRED_LATE_PAID_AFTER_REFUND',
            targetType: 'PAYMENT',
            targetId: preLookup.id,
            reason: `Biller reported PAID after payment ${preLookup.reference} was already REFUNDED`,
            metadata: {
              reference: preLookup.reference,
              billerReference: response.billerReference ?? null,
              source,
            },
            createdAt: asOf ?? this.clock.now(),
          });
        }
        await this.recordIllegalTransitionAudit(
          preLookup.id,
          error.fromState,
          error.toState,
          `${source}_${response.status}`,
          asOf,
        );
      }
      throw error;
    }
  }

  private async applyPaidOutcome(
    current: PaymentRecord,
    response: BillerResponse,
    source: ResolutionSource,
    now: Date,
    tx: TransactionContext,
  ): Promise<OutcomeResolution> {
    if (current.state === PaymentStatus.Completed) {
      if (source === 'CALLBACK') {
        await this.audit.record(
          {
            actorAccountId: null,
            action: 'DUPLICATE_BILLER_CALLBACK_IGNORED',
            targetType: 'PAYMENT',
            targetId: current.id,
            reason: `Ignored duplicate PAID callback for already Completed payment ${current.reference}`,
            metadata: {
              billerReference: response.billerReference ?? null,
            },
            createdAt: now,
          },
          tx,
        );
        return { payment: current, outcome: 'IGNORED_DUPLICATE' };
      }
      return { payment: current, outcome: 'ALREADY_RESOLVED' };
    }

    const nextState = this.stateMachine.transition(
      current.state,
      PaymentStatus.Completed,
      current.id,
    );

    await this.wallet.captureHeldFunds(
      {
        customerAccountId: current.customerAccountId,
        billerCode: current.billerCode,
        paymentId: current.id,
        reference: current.reference,
        amountPiasters: current.amountPiasters,
        feePiasters: current.feePiasters,
      },
      tx,
    );

    if (current.agentAccountId && current.commissionPiasters > 0n) {
      await this.wallet.creditAgentCommission(
        {
          agentAccountId: current.agentAccountId,
          paymentId: current.id,
          reference: current.reference,
          commissionPiasters: current.commissionPiasters,
        },
        tx,
      );
    }

    const updated = await this.paymentRepo.updateTransition(
      {
        paymentId: current.id,
        expectedFromState: current.state,
        nextState,
        billerReference: response.billerReference ?? current.billerReference,
        reason: `Biller confirmed PAID (${source})`,
        nextRetryAt: null,
        updatedAt: now,
      },
      tx,
    );

    await this.audit.record(
      {
        actorAccountId: null,
        action:
          source === 'CALLBACK'
            ? 'PAYMENT_COMPLETED_BY_CALLBACK'
            : 'PAYMENT_COMPLETED',
        targetType: 'PAYMENT',
        targetId: current.id,
        reason: `Completed via ${source}`,
        createdAt: now,
      },
      tx,
    );

    return {
      payment: updated,
      outcome: 'APPLIED',
      notifyType: 'COMPLETED',
    };
  }

  private async applyFailedOutcome(
    current: PaymentRecord,
    response: BillerResponse,
    source: ResolutionSource,
    now: Date,
    tx: TransactionContext,
  ): Promise<OutcomeResolution> {
    if (
      current.state === PaymentStatus.Refunded ||
      (current.state === PaymentStatus.Failed && source === 'CALLBACK')
    ) {
      if (source === 'CALLBACK') {
        await this.audit.record(
          {
            actorAccountId: null,
            action: 'DUPLICATE_BILLER_CALLBACK_IGNORED',
            targetType: 'PAYMENT',
            targetId: current.id,
            reason: `Ignored duplicate FAILED callback for payment ${current.reference} in state ${current.state}`,
            createdAt: now,
          },
          tx,
        );
        return { payment: current, outcome: 'IGNORED_DUPLICATE' };
      }
      return { payment: current, outcome: 'ALREADY_RESOLVED' };
    }

    const failureReason =
      response.message ?? response.errorCode ?? 'Biller refused payment';

    let failedRecord = current;
    if (current.state !== PaymentStatus.Failed) {
      const failedState = this.stateMachine.transition(
        current.state,
        PaymentStatus.Failed,
        current.id,
      );
      failedRecord = await this.paymentRepo.updateTransition(
        {
          paymentId: current.id,
          expectedFromState: current.state,
          nextState: failedState,
          billerReference: response.billerReference ?? current.billerReference,
          failureReason,
          reason: failureReason,
          nextRetryAt: null,
          updatedAt: now,
        },
        tx,
      );
      await this.audit.record(
        {
          actorAccountId: null,
          action: 'PAYMENT_FAILED',
          targetType: 'PAYMENT',
          targetId: current.id,
          reason: failureReason,
          createdAt: now,
        },
        tx,
      );
    }

    await this.wallet.releaseHeldFunds(
      {
        customerAccountId: failedRecord.customerAccountId,
        paymentId: failedRecord.id,
        reference: failedRecord.reference,
        totalPiasters: failedRecord.totalPiasters,
        reason: failureReason,
      },
      tx,
    );

    const refundedState = this.stateMachine.transition(
      failedRecord.state,
      PaymentStatus.Refunded,
      failedRecord.id,
    );
    const refundedRecord = await this.paymentRepo.updateTransition(
      {
        paymentId: failedRecord.id,
        expectedFromState: failedRecord.state,
        nextState: refundedState,
        billerReference:
          response.billerReference ?? failedRecord.billerReference,
        reason: `Hold released after biller refusal (${source})`,
        nextRetryAt: null,
        updatedAt: now,
      },
      tx,
    );

    await this.audit.record(
      {
        actorAccountId: null,
        action: 'FAILED_PAYMENT_REFUNDED',
        targetType: 'PAYMENT',
        targetId: failedRecord.id,
        reason: failureReason,
        createdAt: now,
      },
      tx,
    );

    return {
      payment: refundedRecord,
      outcome: 'APPLIED',
      notifyType: 'FAILED',
      failureReason,
    };
  }

  private async applyUnknownOutcome(
    current: PaymentRecord,
    response: BillerResponse,
    source: ResolutionSource,
    now: Date,
    tx: TransactionContext,
  ): Promise<OutcomeResolution> {
    if (
      current.state === PaymentStatus.Completed ||
      current.state === PaymentStatus.Failed ||
      current.state === PaymentStatus.Refunded ||
      current.state === PaymentStatus.Rejected
    ) {
      if (source === 'CALLBACK') {
        await this.audit.record(
          {
            actorAccountId: null,
            action: 'DUPLICATE_BILLER_CALLBACK_IGNORED',
            targetType: 'PAYMENT',
            targetId: current.id,
            reason: `Ignored late UNKNOWN callback for resolved payment in state ${current.state}`,
            metadata: {
              source,
              state: current.state,
            },
            createdAt: now,
          },
          tx,
        );
        return { payment: current, outcome: 'IGNORED_DUPLICATE' };
      }
      return { payment: current, outcome: 'ALREADY_RESOLVED' };
    }

    if (current.state === PaymentStatus.Unknown) {
      if (source !== 'RECOVERY') {
        await this.audit.record(
          {
            actorAccountId: null,
            action:
              source === 'CALLBACK'
                ? 'DUPLICATE_BILLER_CALLBACK_IGNORED'
                : 'DUPLICATE_UNKNOWN_OUTCOME_IGNORED',
            targetType: 'PAYMENT',
            targetId: current.id,
            reason: `Ignored ${source} UNKNOWN outcome for already-Unknown payment ${current.reference}; retry schedule preserved`,
            metadata: {
              source,
              retryAttempt: current.retryAttempt,
              nextRetryAt: current.nextRetryAt?.toISOString() ?? null,
            },
            createdAt: now,
          },
          tx,
        );
        return {
          payment: current,
          outcome:
            source === 'CALLBACK' ? 'IGNORED_DUPLICATE' : 'ALREADY_RESOLVED',
        };
      }

      const nextAttempt = current.retryAttempt + 1;
      const delayMs = this.config.retryDelaysMs[nextAttempt] ?? null;
      const nextRetryAt =
        delayMs !== null ? new Date(now.getTime() + delayMs) : null;
      const updated = await this.paymentRepo.scheduleNextUnknownRetry(
        {
          paymentId: current.id,
          retryAttempt: nextAttempt,
          nextRetryAt,
          updatedAt: now,
        },
        tx,
      );

      await this.audit.record(
        {
          actorAccountId: null,
          action:
            delayMs !== null
              ? 'UNKNOWN_PAYMENT_RETRY_DEFERRED'
              : 'UNKNOWN_MAX_RETRIES_REACHED',
          targetType: 'PAYMENT',
          targetId: current.id,
          reason:
            response.message ?? 'Payment still UNKNOWN; funds remain HELD',
          metadata: {
            retryAttempt: nextAttempt,
            nextRetryAt: nextRetryAt?.toISOString() ?? null,
            source,
          },
          createdAt: now,
        },
        tx,
      );

      return { payment: updated, outcome: 'STILL_UNKNOWN' };
    }

    const nextState = this.stateMachine.applyEvent(
      current.state,
      PaymentEvent.BillerTimeoutOrPending,
      current.id,
    );
    const firstRetryDelay = this.config.retryDelaysMs[0] ?? 60_000;
    const nextRetryAt = new Date(now.getTime() + firstRetryDelay);
    const updated = await this.paymentRepo.updateTransition(
      {
        paymentId: current.id,
        expectedFromState: current.state,
        nextState,
        billerReference: response.billerReference ?? current.billerReference,
        retryAttempt: 0,
        nextRetryAt,
        reason:
          response.message ?? 'Biller result unknown/timed out; hold preserved',
        updatedAt: now,
      },
      tx,
    );

    await this.audit.record(
      {
        actorAccountId: null,
        action: 'PAYMENT_MARKED_UNKNOWN',
        targetType: 'PAYMENT',
        targetId: current.id,
        reason:
          response.message ??
          'Biller timeout or async pending; funds kept HELD',
        metadata: {
          retryAttempt: 0,
          nextRetryAt: nextRetryAt.toISOString(),
          source,
        },
        createdAt: now,
      },
      tx,
    );

    return { payment: updated, outcome: 'APPLIED' };
  }

  private async recordIllegalTransitionAudit(
    paymentId: string,
    fromState: PaymentStatus,
    toState: PaymentStatus | null,
    context: string,
    asOf?: Date,
    actorAccountId?: string | null,
  ): Promise<void> {
    await this.recordAuditSafely({
      actorAccountId: actorAccountId ?? null,
      action: 'ILLEGAL_STATE_TRANSITION_ATTEMPTED',
      targetType: 'PAYMENT',
      targetId: paymentId,
      reason: `Rejected ${fromState} -> ${toState ?? 'NONE'} (${context})`,
      metadata: { fromState, toState, context },
      createdAt: asOf ?? this.clock.now(),
    });
  }

  private async recordAuditSafely(entry: AuditEntryInput): Promise<void> {
    try {
      await this.audit.record(entry);
    } catch (error) {
      this.logger.warn(
        `Audit write failed for action ${entry.action} on ${entry.targetId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async callWithTimeout<T>(
    timeoutMs: number,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<
    | { readonly timedOut: false; readonly value: T }
    | { readonly timedOut: true }
  > {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<{ readonly timedOut: true }>(
      (resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, timeoutMs);
      },
    );

    let operationPromise: Promise<{
      readonly timedOut: false;
      readonly value: T;
    }>;
    try {
      operationPromise = Promise.resolve(operation(controller.signal)).then(
        (value) => ({
          timedOut: false as const,
          value,
        }),
      );
    } catch (error) {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      throw error;
    }

    // Swallow post-timeout rejections when AbortSignal aborts an in-flight call.
    operationPromise.catch(() => undefined);

    try {
      return await Promise.race([operationPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async emitNotificationIfNeeded(
    resolution: OutcomeResolution,
    asOf?: Date,
  ): Promise<void> {
    if (!resolution.notifyType) {
      return;
    }
    await this.safeNotify({
      paymentId: resolution.payment.id,
      reference: resolution.payment.reference,
      recipientAccountId: resolution.payment.customerAccountId,
      type: resolution.notifyType,
      amountPiasters: resolution.payment.amountPiasters,
      totalPiasters: resolution.payment.totalPiasters,
      reason: resolution.failureReason,
      occurredAt: asOf ?? this.clock.now(),
    });
  }

  private async safeNotify(
    event: Parameters<NotificationPort['notify']>[0],
  ): Promise<void> {
    if (!this.notification) {
      return;
    }
    try {
      await this.notification.notify(event);
    } catch (error) {
      await this.recordAuditSafely({
        actorAccountId: null,
        action: 'NOTIFICATION_DISPATCH_FAILED',
        targetType: 'PAYMENT',
        targetId: event.paymentId,
        reason:
          error instanceof Error
            ? error.message
            : 'Notification dispatch error',
        createdAt: event.occurredAt,
      });
    }
  }
}
