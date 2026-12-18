import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { WorkerModule } from './worker.module.js';
import { NotificationDispatcher } from '../modules/notifications/notification-dispatcher.service.js';
import { ReconciliationService } from '../modules/reconciliation/reconciliation.service.js';
import { PaymentRecoveryService } from '../modules/payment-processing/payment-recovery.service.js';

/**
 * Worker services (event-driven evolution of Notifications and Reconciliation).
 *   WORKER=notifications   consumes payment events, sends SMS/push with retry
 *   WORKER=reconciliation  consumes settlement files and re-queries Unknown payments
 */
async function main() {
  const kind = process.env.WORKER ?? 'notifications';
  const intervalMs = Number(process.env.WORKER_POLL_MS ?? 1000);
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['log', 'warn', 'error'],
  });
  app.enableShutdownHooks();
  const logger = new Logger(`Worker:${kind}`);

  const loops: Array<{
    name: string;
    everyMs: number;
    run: () => Promise<unknown>;
  }> = [];
  if (kind === 'notifications') {
    const dispatcher = app.get(NotificationDispatcher);
    loops.push({
      name: 'notifications',
      everyMs: intervalMs,
      run: () => dispatcher.runOnce(),
    });
  } else if (kind === 'reconciliation') {
    const reconciliation = app.get(ReconciliationService);
    const recovery = app.get(PaymentRecoveryService);
    loops.push({
      name: 'settlement-files',
      everyMs: intervalMs,
      run: () => reconciliation.runOnce(),
    });
    loops.push({
      name: 'unknown-retries',
      everyMs: Number(process.env.RECOVERY_INTERVAL_MS ?? 15_000),
      run: () => recovery.recoverStuckPayments(),
    });
  } else {
    throw new Error(`Unknown WORKER ${kind}`);
  }

  let stopping = false;
  process.on('SIGTERM', () => (stopping = true));
  process.on('SIGINT', () => (stopping = true));
  logger.log(`started (${loops.map((l) => l.name).join(', ')})`);

  await Promise.all(
    loops.map(async (loop) => {
      while (!stopping) {
        try {
          await loop.run();
        } catch (error) {
          logger.error(`${loop.name}: ${(error as Error).message}`);
        }
        await new Promise((r) => setTimeout(r, loop.everyMs));
      }
    }),
  );
  await app.close();
}

void main();
