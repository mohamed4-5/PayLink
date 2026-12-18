import type { PaymentOrchestrator } from './payment-orchestrator.js';
import type { PaymentRecord } from './ports.js';

/**
 * Command pattern implementation for retrying an Unknown payment after
 * 1, 5, and 15 minute intervals (configurable via system_configs).
 */
export class RetryUnknownCommand {
  constructor(
    private readonly orchestrator: Pick<PaymentOrchestrator, 'queryAndResolvePayment'>,
    readonly paymentId: string,
    readonly attempt: number,
    private readonly asOf?: Date,
  ) {
    if (attempt < 1 || attempt > 3) {
      throw new Error(`RetryUnknownCommand attempt must be between 1 and 3, got ${attempt}`);
    }
  }

  async execute(): Promise<PaymentRecord> {
    return this.orchestrator.queryAndResolvePayment(this.paymentId, this.asOf);
  }
}
