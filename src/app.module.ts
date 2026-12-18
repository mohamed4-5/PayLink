import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DatabaseModule } from './database/database.module.js';
import { PaymentModule } from './modules/payment-processing/payment.module.js';

@Module({
  imports: [DatabaseModule, PaymentModule],
import { AccountsModule } from './accounts/accounts.module.js';
import { LedgerModule } from './ledger/ledger.module.js';

@Module({
  imports: [DatabaseModule, AccountsModule, LedgerModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}