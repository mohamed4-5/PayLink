import { Injectable, Optional } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

export interface FeeRuleConfig {
  readonly fixedFeePiasters?: string;
  readonly rateBps?: number;
  readonly minFeePiasters?: string;
  readonly tierThresholdPiasters?: string;
  readonly lowTierFeePiasters?: string;
  readonly highTierFeePiasters?: string;
}

export interface PromotionConfig {
  readonly enabled: boolean;
  readonly billerCode: string;
  readonly startAt: string;
  readonly endAt: string;
}

export interface LimitsConfig {
  readonly singleMinPiasters: string;
  readonly singleMaxPiasters: string;
  readonly dailyBasicPiasters: string;
  readonly dailyVerifiedPiasters: string;
  readonly timezone: string;
}

export interface VelocityConfig {
  readonly maxAttempts: number;
  readonly windowSeconds: number;
  readonly blockDurationMinutes: number;
}

export interface BillerEndpointConfig {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly signingSecret?: string;
  readonly apiVersion?: string;
}

export interface SystemConfigEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: Date;
}

export const DEFAULT_SYSTEM_CONFIGS: Readonly<Record<string, unknown>> = {
  limits: {
    singleMinPiasters: '500', // 5.00 EGP
    singleMaxPiasters: '1000000', // 10,000.00 EGP
    dailyBasicPiasters: '500000', // 5,000.00 EGP
    dailyVerifiedPiasters: '3000000', // 30,000.00 EGP
    timezone: 'Africa/Cairo',
  } satisfies LimitsConfig,
  velocity: {
    maxAttempts: 5,
    windowSeconds: 60,
    blockDurationMinutes: 10,
  } satisfies VelocityConfig,
  fee_rules: {
    ELECTRICITY: { fixedFeePiasters: '250' }, // 2.50 EGP
    WATER: { fixedFeePiasters: '250' }, // 2.50 EGP
    TOPUP: { rateBps: 150, minFeePiasters: '100' }, // 1.5%, min 1.00 EGP
    INTERNET: {
      tierThresholdPiasters: '20000', // 200.00 EGP
      lowTierFeePiasters: '200', // 2.00 EGP
      highTierFeePiasters: '400', // 4.00 EGP
    },
  },
  promotion: {
    enabled: false,
    billerCode: 'ELECTROCO',
    startAt: '2026-01-01T00:00:00.000Z',
    endAt: '2026-01-31T23:59:59.999Z',
  } satisfies PromotionConfig,
  agent_commission_bps: 4000, // 40%
  biller_timeout_ms: 10000,
  unknown_retry_delays_ms: [60000, 300000, 900000], // 1, 5, 15 minutes
  notification_max_retries: 3,
  idempotency_ttl_hours: 24,
  topup_fee: { rate_bps: 150, min_fee_piasters: '100' },
  topup_declined_card_numbers: ['0000000000000000'],
  billers_registry: {
    ELECTROCO: {
      baseUrl: process.env.ELECTROCO_URL ?? 'http://localhost:4001',
      timeoutMs: 10000,
      apiVersion: 'v2',
      signingSecret:
        process.env.ELECTROCO_SIGNING_SECRET ?? 'electroco-dev-hmac-secret-2026',
    },
    AQUACO: {
      baseUrl: process.env.AQUACO_URL ?? 'http://localhost:4002',
      timeoutMs: 10000,
    },
    TOPUPNET: {
      baseUrl: process.env.TOPUPNET_URL ?? 'http://localhost:4003',
      timeoutMs: 10000,
    },
  },
};

export interface ConfigStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<SystemConfigEntry>;
  listAll(): Promise<SystemConfigEntry[]>;
}

@Injectable()
export class ConfigService {
  private readonly cache = new Map<string, SystemConfigEntry>();

  constructor(@Optional() private readonly database?: DatabaseService) {
    const now = new Date();
    for (const [key, value] of Object.entries(DEFAULT_SYSTEM_CONFIGS)) {
      this.cache.set(key, { key, value: structuredClone(value), updatedAt: now });
    }
  }

  async get<T>(key: string, fallback?: T): Promise<T> {
    if (this.database) {
      try {
        const result = await this.database.query<{
          config_key: string;
          config_value: T;
          updated_at: Date;
        }>(
          `SELECT config_key, config_value, updated_at FROM system_configs WHERE config_key = $1 LIMIT 1`,
          [key],
        );
        const row = result.rows[0];
        if (row) {
          this.cache.set(key, {
            key: row.config_key,
            value: row.config_value,
            updatedAt: new Date(row.updated_at),
          });
          return row.config_value;
        }
      } catch {
        // Fallback to cached/default config when DB is unreachable during unit tests
      }
    }

    const cached = this.cache.get(key);
    if (cached !== undefined) {
      return cached.value as T;
    }
    if (fallback !== undefined) {
      return fallback;
    }
    throw new Error(`Missing system configuration key: "${key}"`);
  }

  async set(key: string, value: unknown): Promise<SystemConfigEntry> {
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.length > 80) {
      throw new Error('Configuration key must be 1 to 80 characters.');
    }
    const now = new Date();
    if (this.database) {
      const result = await this.database.query<{
        config_key: string;
        config_value: unknown;
        updated_at: Date;
      }>(
        `
          INSERT INTO system_configs (config_key, config_value, updated_at)
          VALUES ($1, $2::jsonb, NOW())
          ON CONFLICT (config_key)
          DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = NOW()
          RETURNING config_key, config_value, updated_at
        `,
        [trimmedKey, JSON.stringify(value)],
      );
      const row = result.rows[0];
      const entry: SystemConfigEntry = {
        key: row.config_key,
        value: row.config_value,
        updatedAt: new Date(row.updated_at),
      };
      this.cache.set(trimmedKey, entry);
      return entry;
    }

    const entry: SystemConfigEntry = {
      key: trimmedKey,
      value: structuredClone(value),
      updatedAt: now,
    };
    this.cache.set(trimmedKey, entry);
    return entry;
  }

  async listAll(): Promise<SystemConfigEntry[]> {
    if (this.database) {
      try {
        const result = await this.database.query<{
          config_key: string;
          config_value: unknown;
          updated_at: Date;
        }>(
          `SELECT config_key, config_value, updated_at FROM system_configs ORDER BY config_key ASC`,
        );
        for (const row of result.rows) {
          this.cache.set(row.config_key, {
            key: row.config_key,
            value: row.config_value,
            updatedAt: new Date(row.updated_at),
          });
        }
      } catch {
        // Return cached entries
      }
    }
    return [...this.cache.values()].sort((a, b) => a.key.localeCompare(b.key));
  }
}
