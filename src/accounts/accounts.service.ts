import {
  ConflictException,
  Injectable,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { DatabaseService } from '../database/database.service.js';
import {
  AccountResponse,
  AuthUser,
  LoginDto,
  RegisterDto,
} from './accounts.types.js';
import { WalletsService } from '../wallets/wallets.service.js';

@Injectable()
export class AccountsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly jwtService: JwtService,
    private readonly walletsService: WalletsService,
  ) {}

  private validatePhone(phone: string): boolean {
    return /^\+?[0-9]{7,15}$/.test(phone);
  }

  private validatePassword(password: string): boolean {
    return (
      typeof password === 'string' &&
      Buffer.byteLength(password, 'utf8') >= 8 &&
      Buffer.byteLength(password, 'utf8') <= 72
    );
  }

  private async createToken(account: AccountResponse): Promise<string> {
    const payload: AuthUser = {
      sub: account.id,
      phone: account.phone,
      role: account.role,
    };

    return this.jwtService.signAsync(payload, {
      expiresIn: '1h',
    });
  }

  async register(dto: RegisterDto) {
    if (
      typeof dto.name !== 'string' ||
      typeof dto.phone !== 'string' ||
      typeof dto.password !== 'string'
    ) {
      throw new BadRequestException('Invalid registration data.');
    }

    const name = dto.name.trim();
    const phone = dto.phone.trim();

    if (name.length < 2 || name.length > 120) {
      throw new BadRequestException('Name must be 2 to 120 characters.');
    }

    if (!this.validatePhone(phone)) {
      throw new BadRequestException('Invalid phone number.');
    }

    if (!this.validatePassword(dto.password)) {
      throw new BadRequestException('Password must be 8 to 72 bytes long.');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    try {
      const account = await this.database.transaction(async (client) => {
        const result = await client.query<AccountResponse>(
          `
          INSERT INTO accounts (name, phone, password_hash, role)
          VALUES ($1, $2, $3, 'CUSTOMER')
          RETURNING
            id,
            name,
            phone,
            role,
            verification_level,
            status,
            created_at
        `,
          [name, phone, passwordHash],
        );

        const createdAccount = result.rows[0];

        await this.walletsService.createUserWallet(client, createdAccount.id);

        return createdAccount;
      });

      return {
        message: 'Account created successfully.',
        account,
        access_token: await this.createToken(account),
      };
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new ConflictException('Phone number is already registered.');
      }

      throw error;
    }
  }

  async login(dto: LoginDto) {
    if (
      typeof dto.phone !== 'string' ||
      typeof dto.password !== 'string' ||
      !this.validatePhone(dto.phone.trim()) ||
      !this.validatePassword(dto.password)
    ) {
      throw new UnauthorizedException('Invalid phone number or password.');
    }

    const result = await this.database.query<
      AccountResponse & { password_hash: string; blocked_until: Date | null }
    >(
      `
        SELECT
          id,
          name,
          phone,
          password_hash,
          role,
          verification_level,
          status,
          blocked_until,
          created_at
        FROM accounts
        WHERE phone = $1
        LIMIT 1
      `,
      [dto.phone.trim()],
    );

    const account = result.rows[0];

    if (!account) {
      throw new UnauthorizedException('Invalid phone number or password.');
    }

    const passwordMatches = await bcrypt.compare(
      dto.password,
      account.password_hash,
    );

    if (!passwordMatches) {
      throw new UnauthorizedException('Invalid phone number or password.');
    }

    if (
      account.status !== 'ACTIVE' ||
      (account.blocked_until !== null &&
        new Date(account.blocked_until).getTime() > Date.now())
    ) {
      throw new UnauthorizedException('Account is blocked.');
    }

    const {
      password_hash: _passwordHash,
      blocked_until: _blockedUntil,
      ...safeAccount
    } = account;

    return {
      message: 'Login successful.',
      account: safeAccount,
      access_token: await this.createToken(safeAccount),
    };
  }

  async getProfile(userId: string): Promise<AccountResponse> {
    const result = await this.database.query<AccountResponse>(
      `
        SELECT
          id,
          name,
          phone,
          role,
          verification_level,
          status,
          created_at
        FROM accounts
        WHERE id = $1
          AND status = 'ACTIVE'
          AND (blocked_until IS NULL OR blocked_until <= NOW())
      `,
      [userId],
    );

    const account = result.rows[0];

    if (!account) {
      throw new UnauthorizedException('Account is unavailable.');
    }

    return account;
  }
}
