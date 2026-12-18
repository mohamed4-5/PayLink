import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { billerCallbackSchema } from './dto/biller-callback.dto.js';
import { createPaymentSchema } from './dto/create-payment.dto.js';
import { toPaymentResponseDto } from './dto/payment-response.dto.js';
import { PaymentController } from './payment.controller.js';
import { PaymentOrchestrator } from './payment-orchestrator.js';
import {
  IllegalStateTransitionError,
  PaymentStatus,
} from './payment-state-machine.js';
import {
  IdempotencyConflictError,
  InvalidPaymentAmountError,
  PaymentNotFoundError,
} from './ports.js';
import type { PaymentRecord, PaymentRepositoryPort } from './ports.js';

describe('PaymentController & DTO schemas', () => {
  const samplePayment: PaymentRecord = {
    id: 'pay-1',
    reference: 'PAY-1',
    billerReference: 'BLR-1',
    customerAccountId: 'cust-1',
    agentAccountId: 'agent-1',
    billerCode: 'ELECTRO_CO',
    serviceCode: 'ELEC_BILL',
    billFields: { meter: '123' },
    state: PaymentStatus.Completed,
    amountPiasters: 5_000n,
    feePiasters: 100n,
    commissionPiasters: 40n,
    totalPiasters: 5_100n,
    failureReason: null,
    retryAttempt: 0,
    nextRetryAt: null,
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    updatedAt: new Date('2026-01-01T12:00:01.000Z'),
  };

  it('validates createPaymentSchema and billerCallbackSchema strictly without floats', () => {
    const validCreate = createPaymentSchema['~standard'].validate({
      customerAccountId: ' cust-1 ',
      agentAccountId: ' agent-1 ',
      billerCode: 'ELECTRO_CO',
      serviceCode: 'ELEC_BILL',
      amountPiasters: '5000',
      billFields: { meter: '1' },
    });
    expect('value' in validCreate && validCreate.value.amountPiasters).toBe(
      5_000n,
    );

    expect('issues' in createPaymentSchema['~standard'].validate(null)).toBe(
      true,
    );
    expect(
      'issues' in
        createPaymentSchema['~standard'].validate({
          customerAccountId: '',
          agentAccountId: '   ',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 5000,
          billFields: [],
        }),
    ).toBe(true);

    const validCb = billerCallbackSchema['~standard'].validate({
      reference: ' PAY-1 ',
      status: 'PAID',
      billerReference: ' B-1 ',
    });
    expect('value' in validCb && validCb.value.reference).toBe('PAY-1');

    expect('issues' in billerCallbackSchema['~standard'].validate([])).toBe(
      true,
    );
    expect(
      'issues' in
        billerCallbackSchema['~standard'].validate({
          reference: '',
          status: 'BOGUS',
          reason: 123,
        }),
    ).toBe(true);
  });

  it('maps orchestrator outcomes to HTTP statuses and domain errors to 400/404/409', async () => {
    const processPayment = vi.fn();
    const handleBillerCallback = vi.fn();
    const findByReference = vi.fn();
    const getStateHistory = vi.fn();

    const orchestrator = {
      processPayment,
      handleBillerCallback,
    } as unknown as PaymentOrchestrator;
    const paymentRepo = {
      findByReference,
      getStateHistory,
    } as unknown as PaymentRepositoryPort;

    const controller = new PaymentController(orchestrator, paymentRepo);
    const makeRes = () => {
      const statusSpy = vi.fn();
      return { res: { status: statusSpy } as unknown as Response, statusSpy };
    };

    await expect(
      controller.createPayment(
        '  ',
        {
          customerAccountId: 'cust-1',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 5_000n,
          billFields: {},
        },
        makeRes().res,
      ),
    ).rejects.toThrow(BadRequestException);

    // 200 OK Completed
    processPayment.mockResolvedValueOnce({
      payment: samplePayment,
      replayed: false,
    });
    const okRes = makeRes();
    const okBody = await controller.createPayment(
      'idem-1',
      {
        customerAccountId: 'cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 5_000n,
        billFields: {},
      },
      okRes.res,
    );
    expect(okRes.statusSpy).toHaveBeenCalledWith(HttpStatus.OK);
    expect(okBody.payment.totalPiasters).toBe('5100');

    // 202 Accepted Unknown
    processPayment.mockResolvedValueOnce({
      payment: { ...samplePayment, state: PaymentStatus.Unknown },
      replayed: false,
    });
    const accRes = makeRes();
    await controller.createPayment(
      'idem-2',
      {
        customerAccountId: 'cust-1',
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        amountPiasters: 5_000n,
        billFields: {},
      },
      accRes.res,
    );
    expect(accRes.statusSpy).toHaveBeenCalledWith(HttpStatus.ACCEPTED);

    // 422 Rejected
    processPayment.mockResolvedValueOnce({
      payment: { ...samplePayment, state: PaymentStatus.Rejected },
      replayed: false,
    });
    const rejRes = makeRes();
    await controller.createPayment(
      'idem-3',
      {
        customerAccountId: 'cust-1',
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        amountPiasters: 5_000n,
        billFields: {},
      },
      rejRes.res,
    );
    expect(rejRes.statusSpy).toHaveBeenCalledWith(
      HttpStatus.UNPROCESSABLE_ENTITY,
    );

    // Error mappings: 400 / 409 / 404
    processPayment.mockRejectedValueOnce(
      new InvalidPaymentAmountError('bad amount'),
    );
    await expect(
      controller.createPayment(
        'idem-4',
        {
          customerAccountId: 'cust-1',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 5_000n,
          billFields: {},
        },
        makeRes().res,
      ),
    ).rejects.toThrow(BadRequestException);

    processPayment.mockRejectedValueOnce(
      new IdempotencyConflictError('cust-1', 'idem-5'),
    );
    await expect(
      controller.createPayment(
        'idem-5',
        {
          customerAccountId: 'cust-1',
          billerCode: 'ELECTRO_CO',
          serviceCode: 'ELEC_BILL',
          amountPiasters: 5_000n,
          billFields: {},
        },
        makeRes().res,
      ),
    ).rejects.toThrow(ConflictException);

    handleBillerCallback.mockRejectedValueOnce(
      new PaymentNotFoundError('PAY-MISSING'),
    );
    await expect(
      controller.handleCallback('TOPUP_NET', {
        reference: 'PAY-MISSING',
        status: 'PAID',
      }),
    ).rejects.toThrow(NotFoundException);

    handleBillerCallback.mockRejectedValueOnce(
      new IllegalStateTransitionError({
        fromState: PaymentStatus.Completed,
        toState: PaymentStatus.Failed,
      }),
    );
    await expect(
      controller.handleCallback('TOPUP_NET', {
        reference: 'PAY-1',
        status: 'FAILED',
      }),
    ).rejects.toThrow(ConflictException);

    findByReference.mockResolvedValueOnce(null);
    await expect(controller.getByReference('PAY-NONE')).rejects.toThrow(
      NotFoundException,
    );

    findByReference.mockResolvedValueOnce(samplePayment);
    getStateHistory.mockResolvedValueOnce([
      {
        id: 'h-1',
        paymentId: 'pay-1',
        fromState: null,
        toState: PaymentStatus.Initiated,
        reason: 'Payment initiated',
        changedAt: new Date('2026-01-01T12:00:00.000Z'),
      },
    ]);
    const got = await controller.getByReference('PAY-1');
    expect(got).toEqual(
      toPaymentResponseDto(samplePayment, [
        {
          id: 'h-1',
          paymentId: 'pay-1',
          fromState: null,
          toState: PaymentStatus.Initiated,
          reason: 'Payment initiated',
          changedAt: new Date('2026-01-01T12:00:00.000Z'),
        },
      ]),
    );
  });
});
