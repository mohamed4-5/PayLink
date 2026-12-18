import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DatabaseModule } from './database/database.module.js';
import { SharedModule } from './shared/shared.module.js';
import { PaymentModule } from './modules/payment-processing/payment.module.js';
import { AccountsModule } from './accounts/accounts.module.js';
import { LedgerModule } from './ledger/ledger.module.js';
import { FeesModule } from './modules/fees/fees.module.js';
import { FraudModule } from './modules/fraud/fraud.module.js';
import { BillerCatalogModule } from './modules/biller-catalog/biller-catalog.module.js';
import { BillerIntegrationModule } from './modules/biller-integration/biller-integration.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { ReconciliationModule } from './modules/reconciliation/reconciliation.service.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { OpenApiModule } from './openapi/openapi.module.js';
import { EventsModule } from './modules/events/events.module.js';

@Module({
  imports: [
    DatabaseModule,
    SharedModule,
    EventsModule,
    PaymentModule,
    AccountsModule,
    LedgerModule,
    FeesModule,
    FraudModule,
    BillerCatalogModule,
    BillerIntegrationModule,
    NotificationsModule,
    ReconciliationModule,
    AdminModule,
    OpenApiModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
