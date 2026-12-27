import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module.js';
import { TopUpsService } from './topups.service.js';

@Module({
  imports: [LedgerModule],
  providers: [TopUpsService],
  exports: [TopUpsService],
})
export class TopUpsModule {}
