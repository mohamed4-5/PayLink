import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TopUpsService } from './topups.service.js';

describe('TopUpsService', () => {
  let service: TopUpsService;
  let database: any;
  let ledgerService: any;
  let client: any;

  const customerId = 'customer-1';
  const agentId = '123e4567-e89b-12d3-a456-426614174000';

  const feeConfig = {
    rate_bps: 150,
    min_fee_piasters: '100',
  };

  beforeEach(() => {
    vi.clearAllMocks();

    client = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    };

    database = {
      query: vi.fn(),
      transaction: vi.fn(async (callback: any) => callback(client)),
    };

    ledgerService = {
      recordTransactionWithClient: vi.fn().mockResolvedValue({
        groupId: 'group-1',
      }),
    };

    service = new TopUpsService(database, ledgerService);

    database.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM accounts')) {
        return {
          rows: [{ id: customerId, role: 'CUSTOMER' }],
        };
      }

      if (sql.includes("kind = 'USER'")) {
        return { rows: [{ id: 'customer-wallet' }] };
      }

      if (sql.includes("config_key = 'topup_fee'")) {
        return { rows: [{ config_value: feeConfig }] };
      }

      if (sql.includes('topup_declined_card_numbers')) {
        return { rows: [{ config_value: [] }] };
      }

      if (sql.includes('kind = $1')) {
        return { rows: [{ id: 'system-wallet' }] };
      }

      return { rows: [] };
    });
  });

  describe('onModuleInit', () => {
    it('initializes top-up configurations', async () => {
      await service.onModuleInit();

      expect(database.query).toHaveBeenCalledOnce();
      expect(database.query).toHaveBeenCalledWith(
        expect.stringContaining('topup_fee'),
      );
    });
  });

  describe('topUp validation', () => {
    it('rejects invalid method', async () => {
      await expect(
        service.topUp(customerId, {
          method: 'INVALID',
          amountPiasters: '1000',
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects zero amount', async () => {
      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '0',
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects negative amount', async () => {
      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '-100',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects amount larger than BIGINT', async () => {
      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '9223372036854775808',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects inactive customer', async () => {
      database.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM accounts')) {
          return { rows: [] };
        }
        return { rows: [{ id: 'wallet-1' }] };
      });

      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '10000',
          cardNumber: '4111111111111111',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects missing user wallet', async () => {
      database.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM accounts')) {
          return { rows: [{ id: customerId, role: 'CUSTOMER' }] };
        }
        if (sql.includes("kind = 'USER'")) {
          return { rows: [] };
        }
        return { rows: [{ config_value: feeConfig }] };
      });

      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '10000',
          cardNumber: '4111111111111111',
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('CARD top-up', () => {
    it('completes card top-up and writes audit log', async () => {
      const result = await service.topUp(customerId, {
        method: 'CARD',
        amountPiasters: '10000',
        cardNumber: '4111111111111111',
      });

      expect(result).toEqual({
        groupId: 'group-1',
        method: 'CARD',
        amountPiasters: '10000',
        feePiasters: '150',
        totalPiasters: '10150',
        status: 'COMPLETED',
      });

      expect(ledgerService.recordTransactionWithClient).toHaveBeenCalledOnce();
      expect(client.query).toHaveBeenCalledOnce();
    });

    it('rejects invalid card number', async () => {
      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '10000',
          cardNumber: '123',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects declined card', async () => {
      database.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM accounts')) {
          return { rows: [{ id: customerId, role: 'CUSTOMER' }] };
        }
        if (sql.includes("kind = 'USER'")) {
          return { rows: [{ id: 'customer-wallet' }] };
        }
        if (sql.includes("config_key = 'topup_fee'")) {
          return { rows: [{ config_value: feeConfig }] };
        }
        if (sql.includes('topup_declined_card_numbers')) {
          return {
            rows: [{ config_value: ['0000000000000000'] }],
          };
        }
        return { rows: [{ id: 'system-wallet' }] };
      });

      await expect(
        service.topUp(customerId, {
          method: 'CARD',
          amountPiasters: '10000',
          cardNumber: '0000000000000000',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('AGENT_CASH top-up', () => {
    it('completes cash top-up with minimum fee', async () => {
      const result = await service.topUp(customerId, {
        method: 'AGENT_CASH',
        amountPiasters: '5000',
        agentAccountId: agentId,
      });

      expect(result.feePiasters).toBe('100');
      expect(result.totalPiasters).toBe('5100');
      expect(result.status).toBe('COMPLETED');
    });

    it('rejects invalid agent ID', async () => {
      await expect(
        service.topUp(customerId, {
          method: 'AGENT_CASH',
          amountPiasters: '5000',
          agentAccountId: 'invalid-id',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  it('rejects invalid fee configuration', async () => {
    database.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM accounts')) {
        return { rows: [{ id: customerId, role: 'CUSTOMER' }] };
      }
      if (sql.includes("kind = 'USER'")) {
        return { rows: [{ id: 'customer-wallet' }] };
      }
      if (sql.includes("config_key = 'topup_fee'")) {
        return {
          rows: [
            {
              config_value: {
                rate_bps: -1,
                min_fee_piasters: '100',
              },
            },
          ],
        };
      }
      return { rows: [{ id: 'wallet-1' }] };
    });

    await expect(
      service.topUp(customerId, {
        method: 'CARD',
        amountPiasters: '10000',
        cardNumber: '4111111111111111',
      }),
    ).rejects.toThrow('Invalid top-up fee configuration.');
  });

  it('rolls back when audit log insertion fails', async () => {
    client.query.mockRejectedValue(new Error('Audit failed'));

    await expect(
      service.topUp(customerId, {
        method: 'CARD',
        amountPiasters: '10000',
        cardNumber: '4111111111111111',
      }),
    ).rejects.toThrow('Audit failed');
  });
});
