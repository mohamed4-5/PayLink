import { PaymentModule } from '../modules/payment-processing/payment.module.js';
import { PgPaymentRepository } from '../infrastructure/postgres/pg-payment-repository.js';
import {
  PgAuditPort,
  PgBillerCatalogPort,
  PgIdempotencyPort,
  PgWalletPort,
} from '../infrastructure/postgres/pg-ports.js';
import { PgTransactionPort } from '../infrastructure/postgres/pg-transaction.js';
import { BillerGatewayService } from '../modules/biller-integration/biller-gateway.service.js';
import { FeesService } from '../modules/fees/fees.service.js';
import { FraudService } from '../modules/fraud/fraud.service.js';
import { OutboxNotificationPublisher } from '../modules/notifications/notification-publisher.js';

/**
 * Hexagonal wiring: the payment-processing core only knows its ports; here
 * each port is bound to its PostgreSQL / HTTP adapter.
 */
export const PAYMENT_MODULE = PaymentModule.register({
  exposeController: false,
  config: {
    billerTimeoutMs: Number(process.env.BILLER_TIMEOUT_MS ?? 10_000),
  },
  walletPort: { useExisting: PgWalletPort },
  billerGatewayPort: { useExisting: BillerGatewayService },
  billerCatalogPort: { useExisting: PgBillerCatalogPort },
  idempotencyPort: { useExisting: PgIdempotencyPort },
  auditPort: { useExisting: PgAuditPort },
  fraudCheckPort: { useExisting: FraudService },
  feePort: { useExisting: FeesService },
  paymentRepositoryPort: { useExisting: PgPaymentRepository },
  transactionPort: { useExisting: PgTransactionPort },
  notificationPort: { useExisting: OutboxNotificationPublisher },
});
