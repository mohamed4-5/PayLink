import { Module } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service.js';
import { ConfigService } from '../../shared/config.service.js';
import {
  FRAUD_DATA_SOURCE,
  FraudService,
  PostgresFraudDataSource,
} from './fraud.service.js';

@Module({
  providers: [
    PostgresFraudDataSource,
    {
      provide: FRAUD_DATA_SOURCE,
      useExisting: PostgresFraudDataSource,
    },
    {
      provide: FraudService,
      useFactory: (config: ConfigService, db: DatabaseService) =>
        new FraudService(config, new PostgresFraudDataSource(db)),
      inject: [ConfigService, DatabaseService],
    },
  ],
  exports: [FraudService, PostgresFraudDataSource],
})
export class FraudModule {}
