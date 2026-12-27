import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AccountsService } from './accounts.service.js';

vi.mock('bcrypt', () => ({
  hash: vi.fn(),
  compare: vi.fn(),
}));

describe('AccountsService', () => {
  let service: AccountsService;
  let database: any;
  let jwtService: any;
  let walletsService: any;

  const account = {
    id: 'account-1',
    name: 'Mohamed',
    phone: '01012345678',
    role: 'CUSTOMER',
    verification_level: 'BASIC',
    status: 'ACTIVE',
    created_at: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();

    database = {
      transaction: vi.fn(),
      query: vi.fn(),
    };

    jwtService = {
      signAsync: vi.fn().mockResolvedValue('test-token'),
    };

    walletsService = {
      createUserWallet: vi.fn().mockResolvedValue(undefined),
    };

    service = new AccountsService(database, jwtService, walletsService);

    vi.mocked(bcrypt.hash).mockResolvedValue('hashed-password' as never);
    vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
  });

  describe('register', () => {
    it('registers an account and creates its wallet', async () => {
      database.transaction.mockImplementation(async (callback: any) =>
        callback({
          query: vi.fn().mockResolvedValue({ rows: [account] }),
        }),
      );

      const result = await service.register({
        name: ' Mohamed ',
        phone: '01012345678',
        password: 'Password123',
      });

      expect(result.account).toEqual(account);
      expect(result.access_token).toBe('test-token');
      expect(walletsService.createUserWallet).toHaveBeenCalledWith(
        expect.anything(),
        account.id,
      );
    });

    it('rejects invalid name', async () => {
      await expect(
        service.register({
          name: 'A',
          phone: '01012345678',
          password: 'Password123',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects invalid phone', async () => {
      await expect(
        service.register({
          name: 'Mohamed',
          phone: 'abc',
          password: 'Password123',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects short password', async () => {
      await expect(
        service.register({
          name: 'Mohamed',
          phone: '01012345678',
          password: '123',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate phone number', async () => {
      database.transaction.mockRejectedValue({ code: '23505' });

      await expect(
        service.register({
          name: 'Mohamed',
          phone: '01012345678',
          password: 'Password123',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('login', () => {
    it('logs in with valid credentials', async () => {
      database.query.mockResolvedValue({
        rows: [
          { ...account, password_hash: 'hashed-password', blocked_until: null },
        ],
      });

      const result = await service.login({
        phone: '01012345678',
        password: 'Password123',
      });

      expect(result.access_token).toBe('test-token');
      expect(result.account).not.toHaveProperty('password_hash');
      expect(result.account).not.toHaveProperty('blocked_until');
    });

    it('rejects invalid credentials', async () => {
      database.query.mockResolvedValue({ rows: [] });

      await expect(
        service.login({
          phone: '01012345678',
          password: 'Password123',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects incorrect password', async () => {
      database.query.mockResolvedValue({
        rows: [{ ...account, password_hash: 'hash', blocked_until: null }],
      });
      vi.mocked(bcrypt.compare).mockResolvedValue(false as never);

      await expect(
        service.login({
          phone: '01012345678',
          password: 'Password123',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects blocked account', async () => {
      database.query.mockResolvedValue({
        rows: [
          {
            ...account,
            status: 'BLOCKED',
            password_hash: 'hash',
            blocked_until: null,
          },
        ],
      });

      await expect(
        service.login({
          phone: '01012345678',
          password: 'Password123',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('getProfile', () => {
    it('returns active account profile', async () => {
      database.query.mockResolvedValue({ rows: [account] });

      await expect(service.getProfile(account.id)).resolves.toEqual(account);
    });

    it('rejects unavailable account', async () => {
      database.query.mockResolvedValue({ rows: [] });

      await expect(service.getProfile(account.id)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });
});
