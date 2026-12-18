import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { LedgerEntryInput } from '../ledger/ledger.types.js';
import type {
  TopUpRequest,
  TopUpResult,
} from './topups.types.js';

interface AccountRecord {
  id: string;
  role: string;
}

interface WalletRecord {
  id: string;
}

interface TopUpFeeConfig {
  rate_bps: number;
  min_fee_piasters: string;
}

@Injectable()
export class TopUpsService implements OnModuleInit {
  private readonly maxBigInt = 9223372036854775807n;

  constructor(
    private readonly database: DatabaseService,
    private readonly ledgerService: LedgerService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.database.query(
      `
        INSERT INTO system_configs (config_key, config_value)
        VALUES
          (
            'topup_fee',
            '{"rate_bps": 150, "min_fee_piasters": "100"}'::jsonb
          ),
          (
            'topup_declined_card_numbers',
            '["0000000000000000"]'::jsonb
          )
        ON CONFLICT (config_key) DO NOTHING
      `,
    );
  }

  async topUp(
    customerAccountId: string,
    request: TopUpRequest,
  ): Promise<TopUpResult> {
    if (
      !request ||
      !['CARD', 'AGENT_CASH'].includes(request.method)
    ) {
      throw new BadRequestException('Invalid top-up method.');
    }

    if (
      typeof request.amountPiasters !== 'string' ||
      !/^[1-9]\d*$/.test(request.amountPiasters)
    ) {
      throw new BadRequestException(
        'Top-up amount must be greater than zero.',
      );
    }

    const amount = BigInt(request.amountPiasters);

    if (amount > this.maxBigInt) {
      throw new BadRequestException('Top-up amount is too large.');
    }

    await this.validateAccount(customerAccountId, 'CUSTOMER');

    const customerWallet = await this.getWallet(
      customerAccountId,
    );

    const feeConfig = await this.getFeeConfig();
    const fee = this.calculateFee(amount, feeConfig);
    const total = amount + fee;

    if (total > this.maxBigInt) {
      throw new BadRequestException('Top-up total is too large.');
    }

    const entries: LedgerEntryInput[] = [
      {
        walletId: customerWallet.id,
        entryType: 'TOP_UP',
        bucket: 'AVAILABLE',
        amountPiasters: amount.toString(),
      },
    ];

    if (request.method === 'CARD') {
      await this.validateCard(request.cardNumber);

      const externalWallet = await this.getSystemWallet(
        'EXTERNAL_FUNDING',
      );

      const revenueWallet = await this.getSystemWallet(
        'PLATFORM_REVENUE',
      );

      entries.push(
        {
          walletId: revenueWallet.id,
          entryType: 'FEE',
          bucket: 'AVAILABLE',
          amountPiasters: fee.toString(),
        },
        {
          walletId: externalWallet.id,
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: (-total).toString(),
        },
      );
    } else {
      if (
        typeof request.agentAccountId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          request.agentAccountId,
        )
      ) {
        throw new BadRequestException(
          'A valid agent account ID is required.',
        );
      }

      await this.validateAccount(
        request.agentAccountId,
        'AGENT',
      );

      const agentWallet = await this.getWallet(
        request.agentAccountId,
      );

      const revenueWallet = await this.getSystemWallet(
        'PLATFORM_REVENUE',
      );

      entries.push(
        {
          walletId: revenueWallet.id,
          entryType: 'FEE',
          bucket: 'AVAILABLE',
          amountPiasters: fee.toString(),
        },
        {
          walletId: agentWallet.id,
          entryType: 'TOP_UP',
          bucket: 'AVAILABLE',
          amountPiasters: (-total).toString(),
        },
      );
    }

    return this.database.transaction(async (client) => {
        const transaction =
            await this.ledgerService.recordTransactionWithClient(
            client,
            entries,
            );

        const auditReason = [
            `Top-up via ${request.method}`,
            `amount_piasters=${amount}`,
            `fee_piasters=${fee}`,
            `total_piasters=${total}`,
            ...(request.method === 'AGENT_CASH'
            ? [`agent_account_id=${request.agentAccountId}`]
            : []),
        ].join('; ');

        await client.query(
            `
            INSERT INTO audit_logs (
                actor_account_id,
                action,
                target_type,
                target_id,
                reason
            )
            VALUES ($1, $2, $3, $4, $5)
            `,
            [
            customerAccountId,
            `TOP_UP_${request.method}`,
            'LEDGER_GROUP',
            transaction.groupId,
            auditReason,
            ],
        );

        return {
            groupId: transaction.groupId,
            method: request.method,
            amountPiasters: amount.toString(),
            feePiasters: fee.toString(),
            totalPiasters: total.toString(),
            status: 'COMPLETED',
        };
        });
    }

  private async validateAccount(
    accountId: string,
    expectedRole: 'CUSTOMER' | 'AGENT',
  ): Promise<void> {
    const result = await this.database.query<AccountRecord>(
      `
        SELECT id, role
        FROM accounts
        WHERE id = $1
          AND role = $2
          AND status = 'ACTIVE'
          AND (
            blocked_until IS NULL
            OR blocked_until <= NOW()
          )
      `,
      [accountId, expectedRole],
    );

    if (!result.rows[0]) {
      throw new BadRequestException(
        `An active ${expectedRole.toLowerCase()} account is required.`,
      );
    }
  }

  private async getWallet(
    accountId: string,
  ): Promise<WalletRecord> {
    const result = await this.database.query<WalletRecord>(
      `
        SELECT id
        FROM wallets
        WHERE account_id = $1
          AND kind = 'USER'
        LIMIT 1
      `,
      [accountId],
    );

    if (!result.rows[0]) {
      throw new NotFoundException('User wallet not found.');
    }

    return result.rows[0];
  }

  private async getSystemWallet(
    kind: 'EXTERNAL_FUNDING' | 'PLATFORM_REVENUE',
  ): Promise<WalletRecord> {
    const result = await this.database.query<WalletRecord>(
      `
        SELECT id
        FROM wallets
        WHERE kind = $1
        LIMIT 1
      `,
      [kind],
    );

    if (!result.rows[0]) {
      throw new NotFoundException(
        `System wallet ${kind} not found.`,
      );
    }

    return result.rows[0];
  }

  private async getFeeConfig(): Promise<TopUpFeeConfig> {
    const result = await this.database.query<{
      config_value: TopUpFeeConfig;
    }>(
      `
        SELECT config_value
        FROM system_configs
        WHERE config_key = 'topup_fee'
      `,
    );

    const config = result.rows[0]?.config_value;

    if (
      !config ||
      !Number.isInteger(config.rate_bps) ||
      config.rate_bps < 0 ||
      typeof config.min_fee_piasters !== 'string' ||
      !/^\d+$/.test(config.min_fee_piasters)
    ) {
      throw new Error('Invalid top-up fee configuration.');
    }

    return config;
  }

  private calculateFee(
    amount: bigint,
    config: TopUpFeeConfig,
  ): bigint {
    const rate = BigInt(config.rate_bps);

    // Round half-up to the nearest piaster.
    const percentageFee = (amount * rate + 5000n) / 10000n;

    const minimumFee = BigInt(config.min_fee_piasters);

    return percentageFee < minimumFee
      ? minimumFee
      : percentageFee;
  }

  private async validateCard(
    cardNumber: string | undefined,
  ): Promise<void> {
    if (
      typeof cardNumber !== 'string' ||
      !/^\d{12,19}$/.test(cardNumber)
    ) {
      throw new BadRequestException('Invalid card number.');
    }

    const result = await this.database.query<{
      config_value: string[];
    }>(
      `
        SELECT config_value
        FROM system_configs
        WHERE config_key = 'topup_declined_card_numbers'
      `,
    );

    const declinedCards = result.rows[0]?.config_value ?? [];

    if (declinedCards.includes(cardNumber)) {
      throw new BadRequestException(
        'Card payment was declined.',
      );
    }
  }
}