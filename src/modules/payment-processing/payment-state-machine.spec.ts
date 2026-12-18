import { describe, expect, it } from 'vitest';
import {
  IllegalStateTransitionError,
  PaymentEvent,
  PaymentStateMachine,
  PaymentStatus,
} from './payment-state-machine.js';

describe('PaymentStateMachine', () => {
  const machine = new PaymentStateMachine();

  it('allows every documented valid transition by status and event', () => {
    const validByStatus: ReadonlyArray<[PaymentStatus, PaymentStatus]> = [
      [PaymentStatus.Initiated, PaymentStatus.FundsHeld],
      [PaymentStatus.Initiated, PaymentStatus.Rejected],
      [PaymentStatus.FundsHeld, PaymentStatus.SentToBiller],
      [PaymentStatus.SentToBiller, PaymentStatus.Completed],
      [PaymentStatus.SentToBiller, PaymentStatus.Failed],
      [PaymentStatus.SentToBiller, PaymentStatus.Unknown],
      [PaymentStatus.Unknown, PaymentStatus.Completed],
      [PaymentStatus.Unknown, PaymentStatus.Failed],
      [PaymentStatus.Failed, PaymentStatus.Refunded],
    ];

    for (const [from, to] of validByStatus) {
      expect(machine.canTransition(from, to)).toBe(true);
      expect(machine.transition(from, to, 'pay-1')).toBe(to);
    }

    const validByEvent: ReadonlyArray<
      [PaymentStatus, PaymentEvent, PaymentStatus]
    > = [
      [
        PaymentStatus.Initiated,
        PaymentEvent.ChecksPassed,
        PaymentStatus.FundsHeld,
      ],
      [
        PaymentStatus.Initiated,
        PaymentEvent.ChecksFailed,
        PaymentStatus.Rejected,
      ],
      [PaymentStatus.FundsHeld, PaymentEvent.Sent, PaymentStatus.SentToBiller],
      [
        PaymentStatus.SentToBiller,
        PaymentEvent.BillerConfirmed,
        PaymentStatus.Completed,
      ],
      [
        PaymentStatus.SentToBiller,
        PaymentEvent.BillerRefused,
        PaymentStatus.Failed,
      ],
      [
        PaymentStatus.SentToBiller,
        PaymentEvent.BillerTimeoutOrPending,
        PaymentStatus.Unknown,
      ],
      [
        PaymentStatus.Unknown,
        PaymentEvent.LateConfirmed,
        PaymentStatus.Completed,
      ],
      [PaymentStatus.Unknown, PaymentEvent.LateRefused, PaymentStatus.Failed],
      [
        PaymentStatus.Failed,
        PaymentEvent.HoldReleased,
        PaymentStatus.Refunded,
      ],
    ];

    for (const [from, event, expected] of validByEvent) {
      expect(machine.applyEvent(from, event, 'pay-1')).toBe(expected);
    }
  });

  it('marks Completed, Rejected, and Refunded as final and rejects all outbound transitions', () => {
    const finalStates = [
      PaymentStatus.Completed,
      PaymentStatus.Rejected,
      PaymentStatus.Refunded,
    ];
    const allStates = Object.values(PaymentStatus);

    for (const finalState of finalStates) {
      expect(machine.isFinal(finalState)).toBe(true);
      for (const target of allStates) {
        expect(machine.canTransition(finalState, target)).toBe(false);
        expect(() => machine.transition(finalState, target)).toThrow(
          IllegalStateTransitionError,
        );
      }
    }

    expect(machine.isFinal(PaymentStatus.Initiated)).toBe(false);
    expect(machine.isFinal(PaymentStatus.FundsHeld)).toBe(false);
    expect(machine.isFinal(PaymentStatus.SentToBiller)).toBe(false);
    expect(machine.isFinal(PaymentStatus.Unknown)).toBe(false);
    expect(machine.isFinal(PaymentStatus.Failed)).toBe(false);
  });

  it('forbids Unknown -> Refunded and every unlisted transition', () => {
    const illegalPairs: ReadonlyArray<[PaymentStatus, PaymentStatus]> = [
      [PaymentStatus.Initiated, PaymentStatus.SentToBiller],
      [PaymentStatus.Initiated, PaymentStatus.Completed],
      [PaymentStatus.Initiated, PaymentStatus.Unknown],
      [PaymentStatus.Initiated, PaymentStatus.Failed],
      [PaymentStatus.Initiated, PaymentStatus.Refunded],
      [PaymentStatus.FundsHeld, PaymentStatus.Completed],
      [PaymentStatus.FundsHeld, PaymentStatus.Failed],
      [PaymentStatus.FundsHeld, PaymentStatus.Unknown],
      [PaymentStatus.FundsHeld, PaymentStatus.Rejected],
      [PaymentStatus.FundsHeld, PaymentStatus.Refunded],
      [PaymentStatus.SentToBiller, PaymentStatus.Rejected],
      [PaymentStatus.SentToBiller, PaymentStatus.Refunded],
      [PaymentStatus.Unknown, PaymentStatus.Refunded],
      [PaymentStatus.Unknown, PaymentStatus.Rejected],
      [PaymentStatus.Unknown, PaymentStatus.SentToBiller],
      [PaymentStatus.Failed, PaymentStatus.Completed],
      [PaymentStatus.Failed, PaymentStatus.Unknown],
      [PaymentStatus.Failed, PaymentStatus.Rejected],
    ];

    for (const [from, to] of illegalPairs) {
      expect(machine.canTransition(from, to)).toBe(false);
      expect(() => machine.transition(from, to, 'pay-illegal')).toThrow(
        IllegalStateTransitionError,
      );
    }

    expect(() =>
      machine.applyEvent(PaymentStatus.Unknown, PaymentEvent.HoldReleased),
    ).toThrow(IllegalStateTransitionError);
  });

  it('safely rejects Object.prototype key names and formats event(NONE) fallback', () => {
    const protoKeys = ['toString', 'constructor', 'valueOf', '__proto__'];
    for (const key of protoKeys) {
      expect(() =>
        machine.getState(key as unknown as PaymentStatus),
      ).toThrow(IllegalStateTransitionError);
      expect(() =>
        machine.transition(
          PaymentStatus.Initiated,
          key as unknown as PaymentStatus,
        ),
      ).toThrow(IllegalStateTransitionError);
      expect(() =>
        machine.applyEvent(
          PaymentStatus.Initiated,
          key as unknown as PaymentEvent,
        ),
      ).toThrow(IllegalStateTransitionError);
    }

    const fallbackErr = new IllegalStateTransitionError({
      fromState: PaymentStatus.Unknown,
      toState: null,
    });
    expect(fallbackErr.message).toContain('event(NONE)');
  });
});

