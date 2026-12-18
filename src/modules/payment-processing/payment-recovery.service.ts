import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PaymentOrchestrator } from './payment-orchestrator.js';
import { PaymentStatus } from './payment-state-machine.js';
import {
  AUDIT_PORT,
  CLOCK_PORT,
  DEFAULT_PAYMENT_PROCESSING_CONFIG,
  PAYMENT_CONFIG,
  PAYMENT_REPOSITORY_PORT,
  PaymentNotFoundError,
} from './ports.js';
import type {
  AuditPort,
  ClockPort,
  PaymentProcessingConfig,
  PaymentRecord,
  PaymentRepositoryPort,
} from './ports.js';

export interface RecoveryRunSummary {
  readonly skippedDueToOverlap: boolean;
  readonly rejectedInitiatedIds: readonly string[];
  readonly resumedFundsHeldIds: readonly string[];
  readonly queriedSentToBillerIds: readonly string[];
  readonly retriedUnknownIds: readonly string[];
  readonly skippedOrFailedIds: readonly string[];
}

const SYSTEM_CLOCK: ClockPort = {
  now: () => new Date(),
};

@Injectable()
export class PaymentRecoveryService {
  private readonly logger = new Logger(PaymentRecoveryService.name);
  private readonly config: PaymentProcessingConfig;
  private readonly clock: ClockPort;
  private recoveryInProgress = false;

  constructor(
    private readonly orchestrator: PaymentOrchestrator,
    @Inject(PAYMENT_REPOSITORY_PORT)
    private readonly paymentRepo: PaymentRepositoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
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

  async recoverStuckPayments(asOf?: Date): Promise<RecoveryRunSummary> {
    if (this.recoveryInProgress) {
      return {
        skippedDueToOverlap: true,
        rejectedInitiatedIds: [],
        resumedFundsHeldIds: [],
        queriedSentToBillerIds: [],
        retriedUnknownIds: [],
        skippedOrFailedIds: [],
      };
    }

    this.recoveryInProgress = true;
    try {
      const now = asOf ?? this.clock.now();
      const limit = this.config.recoveryBatchLimit;
      const initiatedCutoff = new Date(
        now.getTime() - this.config.stuckInitiatedThresholdMs,
      );
      const fundsHeldCutoff = new Date(
        now.getTime() - this.config.stuckFundsHeldThresholdMs,
      );
      const sentToBillerCutoff = new Date(
        now.getTime() - this.config.stuckSentToBillerThresholdMs,
      );

      const strandedInitiated = await this.paymentRepo.findStuckPayments(
        PaymentStatus.Initiated,
        initiatedCutoff,
        limit,
      );
      const stuckFundsHeld = await this.paymentRepo.findStuckPayments(
        PaymentStatus.FundsHeld,
        fundsHeldCutoff,
        limit,
      );
      const stuckSentToBiller = await this.paymentRepo.findStuckPayments(
        PaymentStatus.SentToBiller,
        sentToBillerCutoff,
        limit,
      );
      const dueUnknown = await this.paymentRepo.findDueUnknownRetries(
        now,
        limit,
      );

      const rejectedInitiatedIds: string[] = [];
      const resumedFundsHeldIds: string[] = [];
      const queriedSentToBillerIds: string[] = [];
      const retriedUnknownIds: string[] = [];
      const skippedOrFailedIds: string[] = [];

      for (const payment of strandedInitiated) {
        try {
          await this.orchestrator.rejectStrandedInitiated(payment.id, now);
          rejectedInitiatedIds.push(payment.id);
        } catch (error) {
          await this.recordRecoveryError(payment.id, 'Initiated', error, now);
          skippedOrFailedIds.push(payment.id);
        }
      }

      for (const payment of stuckFundsHeld) {
        try {
          await this.orchestrator.resumeStuckFundsHeld(payment.id, now);
          resumedFundsHeldIds.push(payment.id);
        } catch (error) {
          await this.recordRecoveryError(payment.id, 'FundsHeld', error, now);
          skippedOrFailedIds.push(payment.id);
        }
      }

      for (const payment of stuckSentToBiller) {
        try {
          await this.orchestrator.queryAndResolvePayment(payment.id, now);
          queriedSentToBillerIds.push(payment.id);
        } catch (error) {
          await this.recordRecoveryError(
            payment.id,
            'SentToBiller',
            error,
            now,
          );
          skippedOrFailedIds.push(payment.id);
        }
      }

      for (const payment of dueUnknown) {
        try {
          await this.orchestrator.queryAndResolvePayment(payment.id, now);
          retriedUnknownIds.push(payment.id);
        } catch (error) {
          await this.recordRecoveryError(payment.id, 'Unknown', error, now);
          skippedOrFailedIds.push(payment.id);
        }
      }

      return {
        skippedDueToOverlap: false,
        rejectedInitiatedIds,
        resumedFundsHeldIds,
        queriedSentToBillerIds,
        retriedUnknownIds,
        skippedOrFailedIds,
      };
    } finally {
      this.recoveryInProgress = false;
    }
  }

  async recoverPayment(paymentId: string, asOf?: Date): Promise<PaymentRecord> {
    const payment = await this.paymentRepo.findById(paymentId);
    if (!payment) {
      throw new PaymentNotFoundError(paymentId);
    }

    const now = asOf ?? this.clock.now();

    if (payment.state === PaymentStatus.Initiated) {
      return this.orchestrator.rejectStrandedInitiated(payment.id, now);
    }

    if (payment.state === PaymentStatus.FundsHeld) {
      return this.orchestrator.resumeStuckFundsHeld(payment.id, now);
    }

    if (
      payment.state === PaymentStatus.SentToBiller ||
      payment.state === PaymentStatus.Unknown
    ) {
      return this.orchestrator.queryAndResolvePayment(payment.id, now);
    }

    if (payment.state === PaymentStatus.Failed) {
      return this.orchestrator.refundFailedPayment(
        payment.id,
        'Recovery released Failed payment hold',
        null,
        now,
      );
    }

    return payment;
  }

  private async recordRecoveryError(
    paymentId: string,
    stage: string,
    error: unknown,
    now: Date,
  ): Promise<void> {
    try {
      await this.audit.record({
        actorAccountId: null,
        action: 'RECOVERY_STEP_FAILED',
        targetType: 'PAYMENT',
        targetId: paymentId,
        reason:
          error instanceof Error
            ? `${stage} recovery error: ${error.message}`
            : `${stage} recovery error`,
        createdAt: now,
      });
    } catch (auditError) {
      this.logger.warn(
        `Failed to record recovery error audit for ${paymentId} (${stage}): ${
          auditError instanceof Error ? auditError.message : String(auditError)
        }`,
      );
    }
  }
}
