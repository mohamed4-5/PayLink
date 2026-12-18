import { Module } from '@nestjs/common';
import {
  BillerCatalogController,
  BillerCatalogService,
} from './biller-catalog.service.js';
import { AccountsModule } from '../../accounts/accounts.module.js';

@Module({
  imports: [AccountsModule],
  controllers: [BillerCatalogController],
  providers: [BillerCatalogService],
  exports: [BillerCatalogService],
})
export class BillerCatalogModule {}
