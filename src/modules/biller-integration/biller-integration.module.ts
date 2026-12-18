import { Module } from '@nestjs/common';
import { BillerAdapterFactory } from './biller-adapter.factory.js';
import { BillerGatewayService } from './biller-gateway.service.js';

@Module({
  providers: [BillerAdapterFactory, BillerGatewayService],
  exports: [BillerAdapterFactory, BillerGatewayService],
})
export class BillerIntegrationModule {}
