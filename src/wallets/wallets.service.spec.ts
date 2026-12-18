import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotFoundException, InternalServerErrorException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { WalletsService } from './wallets.service.js';

vi.mock('bcrypt', () => ({
  hash: vi.fn(),
}));

describe('WalletsService', () => {
  let service: WalletsService;
  let database: any;

  beforeEach(() => {
    vi.clearAllMocks();

    database = {
      query: vi.fn(),
      transaction: vi.fn(),
    };

    service = new WalletsService(database);

    vi.mocked(bcrypt.hash).mockResolvedValue('hashed-password' as never);
  });

  describe('createUserWallet', () => {
    it('creates a user wallet', async () => {
      const wallet = {
        id: 'wallet-1',
        account_id: 'account-1',
        kind: 'USER',
        currency: 'EGP',
        created_at: new Date(),
      };

      const client = {
        query: vi.fn().mockResolvedValue({ rows: [wallet] }),
      };

      const result = await service.createUserWallet(
        client as any,
        'account-1',
      );

      expect(result).toEqual(wallet);
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining("VALUES ($1, 'USER', 'EGP')"),
        ['account-1'],
      );
    });
  });

  describe('getUserWallet', () => {
    it('returns wallet with balances', async () => {
      const wallet = {
        id: 'wallet-1',
        account_id: 'account-1',
        kind: 'USER',
        currency: 'EGP',
        available_piasters: '10000',
        held_piasters: '2000',
      };

      database.query.mockResolvedValue({ rows: [wallet] });

      await expect(
        service.getUserWallet('account-1'),
      ).resolves.toEqual(wallet);
    });

    it('throws when wallet does not exist', async () => {
      database.query.mockResolvedValue({ rows: [] });

      await expect(
        service.getUserWallet('account-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('onModuleInit', () => {
    it('initializes system wallets successfully', async () => {
      database.transaction.mockImplementation(async (callback: any) => {
        const client = {
          query: vi.fn()
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({
              rows: [{ id: 'system-1', role: 'SYSTEM' }],
            })
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({
              rows: [
                { account_id: 'system-1', kind: 'EXTERNAL_FUNDING' },
                { account_id: 'system-1', kind: 'PLATFORM_REVENUE' },
              ],
            }),
        };

        return callback(client);
      });

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(database.transaction).toHaveBeenCalledOnce();
    });

    it('rejects an existing account with an invalid role', async () => {
      database.transaction.mockImplementation(async (callback: any) => {
        const client = {
          query: vi.fn().mockResolvedValue({
            rows: [{ id: 'system-1', role: 'CUSTOMER' }],
          }),
        };

        return callback(client);
      });

      await expect(
        service.onModuleInit(),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });
});