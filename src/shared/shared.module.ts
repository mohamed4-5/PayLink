import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';
import { ConfigService } from './config.service.js';

@Global()
@Module({
  providers: [ConfigService, AuditService],
  exports: [ConfigService, AuditService],
})
export class SharedModule {}
