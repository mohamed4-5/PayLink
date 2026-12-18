import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module.js';
import { WalletsModule } from '../wallets/wallets.module.js';
import {
  AdminController,
  BillersController,
  ReconciliationController,
  SupportController,
} from '../modules/admin/admin.controller.js';
import { AdminService } from '../modules/admin/admin.service.js';
import { PaymentQueriesService } from '../modules/payments-api/payment-queries.service.js';
import { PaymentsApiController } from '../modules/payments-api/payments-api.controller.js';
import { RefundsService } from '../modules/payments-api/refunds.service.js';
import { ReconciliationService } from '../modules/reconciliation/reconciliation.service.js';
import { NotificationDispatcher } from '../modules/notifications/notification-dispatcher.service.js';
import { PAYMENT_MODULE } from './payment-wiring.js';

@Module({
  imports: [AccountsModule, WalletsModule, PAYMENT_MODULE],
  controllers: [
    PaymentsApiController,
    BillersController,
    AdminController,
    SupportController,
    ReconciliationController,
  ],
  providers: [
    PaymentQueriesService,
    RefundsService,
    ReconciliationService,
    AdminService,
    NotificationDispatcher,
  ],
  exports: [ReconciliationService, NotificationDispatcher, PAYMENT_MODULE],
})
export class ApiModule {}
