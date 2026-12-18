import { Injectable } from '@nestjs/common';
import type {
  BillerGatewayPort,
  BillerInquiryRequest,
  BillerInquiryResponse,
  BillerPayRequest,
  BillerQueryRequest,
  BillerResponse,
} from '../payment-processing/ports.js';
import { BillerAdapterFactory } from './biller-adapter.factory.js';

@Injectable()
export class BillerGatewayService implements BillerGatewayPort {
  constructor(private readonly factory: BillerAdapterFactory) {}

  inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    return this.factory
      .forBiller(request.billerCode)
      .inquire(request.billFields, request.signal);
  }

  pay(request: BillerPayRequest): Promise<BillerResponse> {
    return this.factory
      .forBiller(request.billerCode)
      .pay(
        request.reference,
        request.amountPiasters,
        request.billFields,
        request.signal,
      );
  }

  queryStatus(request: BillerQueryRequest): Promise<BillerResponse> {
    return this.factory
      .forBiller(request.billerCode)
      .query(request.reference, request.signal);
  }
}
