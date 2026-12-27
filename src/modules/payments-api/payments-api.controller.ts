import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../../accounts/jwt-auth.guard.js';
import type { AuthUser } from '../../accounts/accounts.types.js';
import { BillerCatalogService } from '../biller-catalog/biller-catalog.service.js';
import {
  BillerGatewayService,
  CallbackAuthError,
} from '../biller-integration/biller-gateway.service.js';
import { InquiryNotSupportedError } from '../biller-integration/biller-adapter.js';
import { toPaymentResponseDto } from '../payment-processing/dto/payment-response.dto.js';
import { PaymentOrchestrator } from '../payment-processing/payment-orchestrator.js';
import {
  IllegalStateTransitionError,
  PaymentStatus,
} from '../payment-processing/payment-state-machine.js';
import {
  FEE_PORT,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  InvalidPaymentAmountError,
  InvalidPaymentRequestError,
  PAYMENT_REPOSITORY_PORT,
  PaymentNotFoundError,
} from '../payment-processing/ports.js';
import type {
  FeePort,
  PaymentRepositoryPort,
} from '../payment-processing/ports.js';
import { egpToPiasters, piastersToEgp } from '../../shared/money.js';
import { PaymentQueriesService } from './payment-queries.service.js';
import { RefundsService } from './refunds.service.js';

interface AuthedRequest extends Request {
  user: AuthUser;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const STAFF = new Set(['SUPPORT', 'ADMIN', 'FINANCE']);

function parseAmount(body: Record<string, unknown>): bigint {
  if (
    typeof body.amountPiasters === 'string' &&
    /^[1-9]\d*$/.test(body.amountPiasters)
  ) {
    return BigInt(body.amountPiasters);
  }
  if (typeof body.amountEgp === 'string') {
    try {
      const p = egpToPiasters(body.amountEgp);
      if (p > 0n) return p;
    } catch {
      /* fall through */
    }
  }
  throw new BadRequestException(
    'Give amountPiasters as a digit string (e.g. "35000") or amountEgp as "350.00"',
  );
}

/**
 * Public payment API (customers, agents, support). The customer is taken from
 * the JWT, never from the request body; an agent names the customer it pays for.
 */
@Controller()
export class PaymentsApiController {
  constructor(
    private readonly orchestrator: PaymentOrchestrator,
    private readonly catalog: BillerCatalogService,
    private readonly gateway: BillerGatewayService,
    private readonly queries: PaymentQueriesService,
    private readonly refunds: RefundsService,
    @Inject(FEE_PORT) private readonly fees: FeePort,
    @Inject(PAYMENT_REPOSITORY_PORT)
    private readonly payments: PaymentRepositoryPort,
  ) {}

  /** FR-8: amount due, fee and total before paying. */
  @Post('bills/inquiry')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async inquiry(
    @Req() req: AuthedRequest,
    @Body() body: Record<string, unknown>,
  ) {
    const billerCode = str(body?.billerCode);
    const serviceCode = str(body?.serviceCode);
    const billFields = (body?.billFields ?? {}) as Record<string, unknown>;
    await this.catalog.validateBillFields(billerCode, serviceCode, billFields);
    let amountPiasters: bigint;
    let inquirySupported = true;
    try {
      amountPiasters = (
        await this.gateway.inquire({
          billerCode,
          serviceCode,
          billFields,
          signal: AbortSignal.timeout(10_000),
        })
      ).amountPiasters;
    } catch (error) {
      if (error instanceof InquiryNotSupportedError) {
        inquirySupported = false;
        amountPiasters = parseAmount(body);
      } else {
        throw new BadRequestException(
          `biller unavailable: ${(error as Error).message}`,
        );
      }
    }
    const quote = await this.fees.quote({
      billerCode,
      serviceCode,
      amountPiasters,
      hasAgent: req.user.role === 'AGENT',
      at: new Date(),
    });
    return {
      billerCode,
      serviceCode,
      inquirySupported,
      amountPiasters: quote.amountPiasters.toString(),
      feePiasters: quote.feePiasters.toString(),
      totalPiasters: quote.totalPiasters.toString(),
      amountEgp: piastersToEgp(quote.amountPiasters),
      feeEgp: piastersToEgp(quote.feePiasters),
      totalEgp: piastersToEgp(quote.totalPiasters),
    };
  }

  /** FR-9 / FR-10 / FR-17: pay a bill, idempotent by the Idempotency-Key header. */
  @Post('payments')
  @UseGuards(JwtAuthGuard)
  async pay(
    @Req() req: AuthedRequest,
    @Headers('idempotency-key') rawKey: string | undefined,
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 120) {
      throw new BadRequestException(
        'Idempotency-Key header is required (max 120 chars)',
      );
    }
    let customerAccountId: string;
    let agentAccountId: string | null = null;
    if (req.user.role === 'CUSTOMER') {
      customerAccountId = req.user.sub;
    } else if (req.user.role === 'AGENT') {
      if (
        typeof body?.customerAccountId !== 'string' ||
        !UUID.test(body.customerAccountId)
      ) {
        throw new BadRequestException(
          'Agents must give the customerAccountId they pay for',
        );
      }
      customerAccountId = body.customerAccountId;
      agentAccountId = req.user.sub;
    } else {
      throw new ForbiddenException('Only customers and agents can pay bills');
    }
    const billerCode = str(body?.billerCode);
    const serviceCode = str(body?.serviceCode);
    const billFields = (body?.billFields ?? {}) as Record<string, unknown>;
    const amountPiasters = parseAmount(body);
    await this.catalog.validateBillFields(billerCode, serviceCode, billFields);

    try {
      const result = await this.orchestrator.processPayment({
        customerAccountId,
        agentAccountId,
        idempotencyKey,
        billerCode,
        serviceCode,
        amountPiasters,
        billFields,
      });
      const state = result.payment.state;
      res.status(
        result.replayed || state === PaymentStatus.Completed
          ? 200
          : state === PaymentStatus.Unknown
            ? 202
            : state === PaymentStatus.Rejected ||
                state === PaymentStatus.Refunded ||
                state === PaymentStatus.Failed
              ? 422
              : 200,
      );
      return {
        replayed: result.replayed,
        message: this.customerMessage(state, result.payment.failureReason),
        payment: toPaymentResponseDto(result.payment),
      };
    } catch (error) {
      throw this.mapError(error);
    }
  }

  @Get('payments')
  @UseGuards(JwtAuthGuard)
  listMine(
    @Req() req: AuthedRequest,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.queries.listForAccount(
      req.user.sub,
      Number(limit ?? 20),
      Number(offset ?? 0),
    );
  }

  /** FR-20: owner, the agent who paid, or staff can see a payment with its history. */
  @Get('payments/:reference')
  @UseGuards(JwtAuthGuard)
  async getOne(
    @Req() req: AuthedRequest,
    @Param('reference') reference: string,
  ) {
    const payment = await this.payments.findByReference(reference);
    if (!payment)
      throw new NotFoundException(`Payment not found: ${reference}`);
    const isOwner =
      payment.customerAccountId === req.user.sub ||
      payment.agentAccountId === req.user.sub;
    if (!isOwner && !STAFF.has(req.user.role))
      throw new NotFoundException(`Payment not found: ${reference}`);
    const history = await this.payments.getStateHistory(payment.id);
    return toPaymentResponseDto(payment, history);
  }

  /** FR-27: customer asks for a refund of a completed payment. */
  @Post('payments/:reference/refund-requests')
  @UseGuards(JwtAuthGuard)
  requestRefund(
    @Req() req: AuthedRequest,
    @Param('reference') reference: string,
    @Body() body: { reason?: string },
  ) {
    return this.refunds.request(reference, req.user.sub, body?.reason ?? '');
  }

  /**
   * FR-14: asynchronous biller callbacks. Authenticated with a shared token
   * (header X-Callback-Token or ?token=) and translated by the biller's adapter.
   */
  @Post('payments/callbacks/:billerCode')
  @HttpCode(HttpStatus.OK)
  async callback(
    @Param('billerCode') billerCode: string,
    @Headers('x-callback-token') headerToken: string | undefined,
    @Query('token') queryToken: string | undefined,
    @Body() body: unknown,
  ) {
    let callback;
    try {
      callback = this.gateway.translateCallback(
        billerCode,
        headerToken ?? queryToken,
        body,
      );
    } catch (error) {
      if (error instanceof CallbackAuthError)
        throw new UnauthorizedException(error.message);
      throw new BadRequestException((error as Error).message);
    }
    try {
      const result = await this.orchestrator.handleBillerCallback({
        ...callback,
        billerCode,
      });
      return {
        outcome: result.outcome,
        payment: toPaymentResponseDto(result.payment),
      };
    } catch (error) {
      throw this.mapError(error);
    }
  }

  private customerMessage(state: PaymentStatus, reason: string | null): string {
    switch (state) {
      case PaymentStatus.Completed:
        return 'Payment completed.';
      case PaymentStatus.Unknown:
        return 'Your payment is being processed. You will get an SMS with the result; the money stays on hold.';
      case PaymentStatus.Rejected:
        return `Payment rejected: ${reason ?? 'not allowed'}.`;
      case PaymentStatus.Refunded:
      case PaymentStatus.Failed:
        return `Payment failed: ${reason ?? 'biller refused'}. The money was returned to your wallet.`;
      default:
        return `Payment is ${state}.`;
    }
  }

  private mapError(error: unknown): Error {
    if (
      error instanceof InvalidPaymentRequestError ||
      error instanceof InvalidPaymentAmountError
    ) {
      return new BadRequestException(error.message);
    }
    if (error instanceof PaymentNotFoundError)
      return new NotFoundException(error.message);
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
