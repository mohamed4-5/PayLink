import { describe, expect, it } from 'vitest';
import { PaymentOrchestrator } from './payment-orchestrator.js';
import { RetryUnknownCommand } from './retry-unknown.command.js';
import { PaymentStatus } from './payment-state-machine.js';

describe('RetryUnknownCommand (Command pattern)', () => {
  it('invokes queryAndResolvePayment for valid retry attempts 1..3', async () => {
    const called: string[] = [];
    const fakeOrchestrator = {
      queryAndResolvePayment: async (paymentId: string) => {
        called.push(paymentId);
        return { id: paymentId, state: PaymentStatus.Completed };
      },
    } as unknown as Pick<PaymentOrchestrator, 'queryAndResolvePayment'>;

    const cmd = new RetryUnknownCommand(fakeOrchestrator, 'pay-42', 1);
    const res = await cmd.execute();
    expect(res.state).toBe(PaymentStatus.Completed);
    expect(called).toEqual(['pay-42']);
  });

  it('rejects attempts outside 1..3', () => {
    const fakeOrchestrator = {
      queryAndResolvePayment: async () => {
        throw new Error('unused');
      },
    } as unknown as Pick<PaymentOrchestrator, 'queryAndResolvePayment'>;

    expect(() => new RetryUnknownCommand(fakeOrchestrator, 'pay-42', 0)).toThrow();
    expect(() => new RetryUnknownCommand(fakeOrchestrator, 'pay-42', 4)).toThrow();
  });
});
