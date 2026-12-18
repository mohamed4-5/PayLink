import { Injectable } from '@nestjs/common';

export enum PaymentStatus {
  Initiated = 'INITIATED',
  FundsHeld = 'FUNDS_HELD',
  SentToBiller = 'SENT_TO_BILLER',
  Completed = 'COMPLETED',
  Failed = 'FAILED',
  Unknown = 'UNKNOWN',
  Rejected = 'REJECTED',
  Refunded = 'REFUNDED',
}

export enum PaymentEvent {
  ChecksPassed = 'CHECKS_PASSED',
  ChecksFailed = 'CHECKS_FAILED',
  Sent = 'SENT',
  BillerConfirmed = 'BILLER_CONFIRMED',
  BillerRefused = 'BILLER_REFUSED',
  /**
   * Covers both synchronous biller timeouts (>10s) and asynchronous "accepted/pending" responses (e.g. TopUpNet).
   */
  BillerTimeoutOrPending = 'BILLER_TIMEOUT_OR_PENDING',
  LateConfirmed = 'LATE_CONFIRMED',
  LateRefused = 'LATE_REFUSED',
  HoldReleased = 'HOLD_RELEASED',
}

export class IllegalStateTransitionError extends Error {
  readonly fromState: PaymentStatus;
  readonly toState: PaymentStatus | null;
  readonly event?: PaymentEvent;
  readonly paymentId?: string;

  constructor(params: {
    fromState: PaymentStatus;
    toState: PaymentStatus | null;
    event?: PaymentEvent;
    paymentId?: string;
    message?: string;
  }) {
    const targetDesc = params.toState ?? `event(${params.event ?? 'NONE'})`;
    const paymentSuffix = params.paymentId
      ? ` for payment ${params.paymentId}`
      : '';
    super(
      params.message ??
        `Illegal payment state transition: ${params.fromState} -> ${targetDesc}${paymentSuffix}`,
    );
    this.name = 'IllegalStateTransitionError';
    this.fromState = params.fromState;
    this.toState = params.toState;
    this.event = params.event;
    this.paymentId = params.paymentId;
  }
}

export interface PaymentState {
  readonly status: PaymentStatus;
  readonly isFinal: boolean;
  canTransitionTo(target: PaymentStatus): boolean;
  transitionTo(target: PaymentStatus, paymentId?: string): PaymentState;
  onEvent(event: PaymentEvent, paymentId?: string): PaymentState;
}

abstract class BasePaymentState implements PaymentState {
  abstract readonly status: PaymentStatus;
  abstract readonly isFinal: boolean;
  protected abstract readonly eventMap: ReadonlyMap<
    PaymentEvent,
    PaymentStatus
  >;
  private cachedAllowedTargets: ReadonlySet<PaymentStatus> | null = null;

  private getAllowedTargets(): ReadonlySet<PaymentStatus> {
    if (!this.cachedAllowedTargets) {
      this.cachedAllowedTargets = new Set(this.eventMap.values());
    }
    return this.cachedAllowedTargets;
  }

  canTransitionTo(target: PaymentStatus): boolean {
    return this.getAllowedTargets().has(target);
  }

  transitionTo(target: PaymentStatus, paymentId?: string): PaymentState {
    if (!this.canTransitionTo(target)) {
      throw new IllegalStateTransitionError({
        fromState: this.status,
        toState: target,
        paymentId,
      });
    }
    const nextState = STATE_REGISTRY.get(target);
    if (!nextState) {
      throw new IllegalStateTransitionError({
        fromState: this.status,
        toState: target,
        paymentId,
        message: `Unknown target payment status: ${String(target)}`,
      });
    }
    return nextState;
  }

  onEvent(event: PaymentEvent, paymentId?: string): PaymentState {
    const target = this.eventMap.get(event);
    if (!target) {
      throw new IllegalStateTransitionError({
        fromState: this.status,
        toState: null,
        event,
        paymentId,
      });
    }
    return this.transitionTo(target, paymentId);
  }
}

export class InitiatedState extends BasePaymentState {
  readonly status = PaymentStatus.Initiated;
  readonly isFinal = false;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map([
      [PaymentEvent.ChecksPassed, PaymentStatus.FundsHeld],
      [PaymentEvent.ChecksFailed, PaymentStatus.Rejected],
    ]);
}

export class FundsHeldState extends BasePaymentState {
  readonly status = PaymentStatus.FundsHeld;
  readonly isFinal = false;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map([[PaymentEvent.Sent, PaymentStatus.SentToBiller]]);
}

export class SentToBillerState extends BasePaymentState {
  readonly status = PaymentStatus.SentToBiller;
  readonly isFinal = false;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map([
      [PaymentEvent.BillerConfirmed, PaymentStatus.Completed],
      [PaymentEvent.BillerRefused, PaymentStatus.Failed],
      [PaymentEvent.BillerTimeoutOrPending, PaymentStatus.Unknown],
    ]);
}

export class UnknownState extends BasePaymentState {
  readonly status = PaymentStatus.Unknown;
  readonly isFinal = false;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map([
      [PaymentEvent.LateConfirmed, PaymentStatus.Completed],
      [PaymentEvent.LateRefused, PaymentStatus.Failed],
    ]);
}

export class FailedState extends BasePaymentState {
  readonly status = PaymentStatus.Failed;
  readonly isFinal = false;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map([[PaymentEvent.HoldReleased, PaymentStatus.Refunded]]);
}

export class CompletedState extends BasePaymentState {
  readonly status = PaymentStatus.Completed;
  readonly isFinal = true;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map();
}

export class RejectedState extends BasePaymentState {
  readonly status = PaymentStatus.Rejected;
  readonly isFinal = true;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map();
}

export class RefundedState extends BasePaymentState {
  readonly status = PaymentStatus.Refunded;
  readonly isFinal = true;
  protected readonly eventMap: ReadonlyMap<PaymentEvent, PaymentStatus> =
    new Map();
}

const STATE_REGISTRY: ReadonlyMap<PaymentStatus, PaymentState> = new Map<
  PaymentStatus,
  PaymentState
>([
  [PaymentStatus.Initiated, new InitiatedState()],
  [PaymentStatus.FundsHeld, new FundsHeldState()],
  [PaymentStatus.SentToBiller, new SentToBillerState()],
  [PaymentStatus.Unknown, new UnknownState()],
  [PaymentStatus.Failed, new FailedState()],
  [PaymentStatus.Completed, new CompletedState()],
  [PaymentStatus.Rejected, new RejectedState()],
  [PaymentStatus.Refunded, new RefundedState()],
]);

@Injectable()
export class PaymentStateMachine {
  getState(status: PaymentStatus): PaymentState {
    const state = STATE_REGISTRY.get(status);
    if (!state) {
      throw new IllegalStateTransitionError({
        fromState: status,
        toState: null,
        message: `Unknown payment status: ${String(status)}`,
      });
    }
    return state;
  }

  isFinal(status: PaymentStatus): boolean {
    return this.getState(status).isFinal;
  }

  canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
    return this.getState(from).canTransitionTo(to);
  }

  transition(
    from: PaymentStatus,
    to: PaymentStatus,
    paymentId?: string,
  ): PaymentStatus {
    return this.getState(from).transitionTo(to, paymentId).status;
  }

  applyEvent(
    from: PaymentStatus,
    event: PaymentEvent,
    paymentId?: string,
  ): PaymentStatus {
    return this.getState(from).onEvent(event, paymentId).status;
  }
}
