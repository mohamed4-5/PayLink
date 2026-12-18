import { BadRequestException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { LedgerService } from './ledger.service.js';
import { DatabaseService } from '../database/database.service.js';

describe('LedgerService', () => {
  let service: LedgerService;
  let mockClient: {
    query: ReturnType<typeof vi.fn>;
  };
  let database: {
    transaction: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockClient = {
      query: vi.fn(),
    };

    database = {
      transaction: vi.fn(async (callback) => callback(mockClient)),
    };

    service = new LedgerService(
      database as unknown as DatabaseService,
    );
  });

  it('should record a balanced transaction', async () => {
    mockClient.query
      .mockResolvedValueOnce({
        rows: [{ id: 'wallet-1', kind: 'USER' }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'wallet-2', kind: 'EXTERNAL_FUNDING' }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await service.recordTransaction([
      {
        walletId: 'wallet-1',
        entryType: 'TOP_UP',
        bucket: 'AVAILABLE',
        amountPiasters: '10000',
      },
      {
        walletId: 'wallet-2',
        entryType: 'TOP_UP',
        bucket: 'AVAILABLE',
        amountPiasters: '-10000',
      },
    ]);

    expect(result.entriesCount).toBe(2);
    expect(result.groupId).toBeDefined();
    expect(mockClient.query).toHaveBeenCalledTimes(5);
  });

  it('should reject an unbalanced transaction', async () => {
    await expect(
      service.recordTransaction([
        {
          walletId: 'wallet-1',
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: '10000',
        },
        {
          walletId: 'wallet-2',
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: '-9000',
        },
      ]),
    ).rejects.toThrow(BadRequestException);

    expect(database.transaction).toHaveBeenCalledTimes(1);
  });

  it('should reject a transaction with fewer than two entries', async () => {
    await expect(
      service.recordTransaction([
        {
          walletId: 'wallet-1',
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: '10000',
        },
      ]),
    ).rejects.toThrow(BadRequestException);
  });

  it('should reject a transaction with a missing wallet', async () => {
    mockClient.query.mockResolvedValueOnce({
      rows: [],
    });

    await expect(
      service.recordTransaction([
        {
          walletId: 'missing-wallet',
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: '10000',
        },
        {
          walletId: 'system-wallet',
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: '-10000',
        },
      ]),
    ).rejects.toThrow(NotFoundException);
  });

  it('should reject spending more than the user balance', async () => {
    mockClient.query
      .mockResolvedValueOnce({
        rows: [{ id: 'wallet-1', kind: 'USER' }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'wallet-2', kind: 'EXTERNAL_FUNDING' }],
      })
      .mockResolvedValueOnce({
        rows: [
          { bucket: 'AVAILABLE', balance: '5000' },
        ],
      });

    await expect(
      service.recordTransaction([
        {
          walletId: 'wallet-1',
          entryType: 'CHARGE',
          bucket: 'AVAILABLE',
          amountPiasters: '-10000',
        },
        {
          walletId: 'wallet-2',
          entryType: 'CHARGE',
          bucket: 'AVAILABLE',
          amountPiasters: '10000',
        },
      ]),
    ).rejects.toThrow(BadRequestException);
  });
});