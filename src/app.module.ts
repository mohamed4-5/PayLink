import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { DatabaseModule } from './database/database.module.js';
import { AccountsModule } from './accounts/accounts.module.js';
import { LedgerModule } from './ledger/ledger.module.js';
import { CoreModule } from './app-wiring/core.module.js';
import { ApiModule } from './app-wiring/api.module.js';

@Module({
  imports: [
    DatabaseModule,
    CoreModule,
    AccountsModule,
    LedgerModule,
    ApiModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
