import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Res,
  StandardSchemaValidationPipe,
  UsePipes,
} from '@nestjs/common';
import type { Response } from 'express';
import { billerCallbackSchema } from './dto/biller-callback.dto.js';
import type { ValidatedBillerCallbackInput } from './dto/biller-callback.dto.js';
import { createPaymentSchema } from './dto/create-payment.dto.js';
import type { ValidatedCreatePaymentInput } from './dto/create-payment.dto.js';
import {
  CallbackHttpResponseDto,
  PaymentResponseDto,
  ProcessPaymentHttpResponseDto,
  toPaymentResponseDto,
} from './dto/payment-response.dto.js';
import { PaymentOrchestrator } from './payment-orchestrator.js';
import {
  IllegalStateTransitionError,
  PaymentStatus,
} from './payment-state-machine.js';
import {
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InvalidPaymentAmountError,
  InvalidPaymentRequestError,
  PAYMENT_REPOSITORY_PORT,
  PaymentNotFoundError,
} from './ports.js';
import type { PaymentRepositoryPort } from './ports.js';

@Controller('payments')
@UsePipes(new StandardSchemaValidationPipe({ transform: true }))
export class PaymentController {
  constructor(
    private readonly orchestrator: PaymentOrchestrator,
    @Inject(PAYMENT_REPOSITORY_PORT)
    private readonly paymentRepo: PaymentRepositoryPort,
  ) {}

  @Post()
  async createPayment(
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body({ schema: createPaymentSchema }) body: ValidatedCreatePaymentInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProcessPaymentHttpResponseDto> {
    const idempotencyKey =
      typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required');
    }

    try {
      const result = await this.orchestrator.processPayment({
        customerAccountId: body.customerAccountId,
        agentAccountId: body.agentAccountId ?? null,
        idempotencyKey,
        billerCode: body.billerCode,
        serviceCode: body.serviceCode,
        amountPiasters: body.amountPiasters,
        billFields: body.billFields,
      });

      res.status(
        this.resolveCreateStatusCode(result.payment.state, result.replayed),
      );
      return {
        replayed: result.replayed,
        payment: toPaymentResponseDto(result.payment),
      };
    } catch (error) {
      throw this.mapDomainError(error);
    }
  }

  @Post('callbacks/:billerCode')
  @HttpCode(HttpStatus.OK)
  async handleCallback(
    @Param('billerCode') billerCode: string,
    @Body({ schema: billerCallbackSchema }) body: ValidatedBillerCallbackInput,
  ): Promise<CallbackHttpResponseDto> {
    const trimmedBillerCode =
      typeof billerCode === 'string' ? billerCode.trim() : '';
    if (!trimmedBillerCode) {
      throw new BadRequestException('billerCode route parameter is required');
    }

    try {
      const result = await this.orchestrator.handleBillerCallback({
        reference: body.reference,
        billerCode: trimmedBillerCode,
        status: body.status,
        billerReference: body.billerReference,
        errorCode: body.errorCode,
        reason: body.reason,
      });
      return {
        outcome: result.outcome,
        payment: toPaymentResponseDto(result.payment),
      };
    } catch (error) {
      throw this.mapDomainError(error);
    }
  }

  @Get(':reference')
  async getByReference(
    @Param('reference') reference: string,
  ): Promise<PaymentResponseDto> {
    const trimmedReference =
      typeof reference === 'string' ? reference.trim() : '';
    if (!trimmedReference) {
      throw new BadRequestException('reference route parameter is required');
    }

    const payment = await this.paymentRepo.findByReference(trimmedReference);
    if (!payment) {
      throw new NotFoundException(`Payment not found: ${trimmedReference}`);
    }

    const history = await this.paymentRepo.getStateHistory(payment.id);
    return toPaymentResponseDto(payment, history);
  }

  private resolveCreateStatusCode(
    state: PaymentStatus,
    replayed: boolean,
  ): number {
    if (replayed || state === PaymentStatus.Completed) {
      return HttpStatus.OK;
    }
    if (state === PaymentStatus.Unknown) {
      return HttpStatus.ACCEPTED;
    }
    if (
      state === PaymentStatus.Rejected ||
      state === PaymentStatus.Failed ||
      state === PaymentStatus.Refunded
    ) {
      return HttpStatus.UNPROCESSABLE_ENTITY;
    }
    return HttpStatus.OK;
  }

  private mapDomainError(error: unknown): Error {
    if (
      error instanceof InvalidPaymentRequestError ||
      error instanceof InvalidPaymentAmountError
    ) {
      return new BadRequestException(error.message);
    }
    if (error instanceof PaymentNotFoundError) {
      return new NotFoundException(error.message);
    }
    if (
      error instanceof IdempotencyConflictError ||
      error instanceof IdempotencyInProgressError ||
      error instanceof IllegalStateTransitionError
    ) {
      return new ConflictException(error.message);
    }
    return error instanceof Error ? error : new Error(String(error));
  }
}
