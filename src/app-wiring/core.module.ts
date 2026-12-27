import { Global, Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module.js';
import { PgPaymentRepository } from '../infrastructure/postgres/pg-payment-repository.js';
import {
  PgAuditPort,
  PgBillerCatalogPort,
  PgIdempotencyPort,
  PgWalletPort,
} from '../infrastructure/postgres/pg-ports.js';
import { PgTransactionPort } from '../infrastructure/postgres/pg-transaction.js';
import { BillerCatalogService } from '../modules/biller-catalog/biller-catalog.service.js';
import { BillerGatewayService } from '../modules/biller-integration/biller-gateway.service.js';
import { ConfigService } from '../modules/config/config.service.js';
import { OutboxService } from '../modules/events/outbox.service.js';
import { FeesService } from '../modules/fees/fees.service.js';
import { FraudService } from '../modules/fraud/fraud.service.js';
import { OutboxNotificationPublisher } from '../modules/notifications/notification-publisher.js';

const PROVIDERS = [
  ConfigService,
  OutboxService,
  PgTransactionPort,
  PgPaymentRepository,
  PgWalletPort,
  PgIdempotencyPort,
  PgAuditPort,
  PgBillerCatalogPort,
  FeesService,
  FraudService,
  BillerGatewayService,
  BillerCatalogService,
  OutboxNotificationPublisher,
];

/** Infrastructure and module services shared by the API and the workers. */
@Global()
@Module({
  imports: [LedgerModule],
  providers: PROVIDERS,
  exports: [...PROVIDERS, LedgerModule],
})
export class CoreModule {}
