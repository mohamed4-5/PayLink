import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DatabaseModule } from './database/database.module.js';
import { PaymentModule } from './modules/payment-processing/payment.module.js';

@Module({
  imports: [DatabaseModule, PaymentModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}