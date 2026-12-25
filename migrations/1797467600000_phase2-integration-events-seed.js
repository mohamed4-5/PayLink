/**
 * Phase 2 schema changes:
 *  - outbox_events: transactional outbox used as the event bus between the API
 *    and the Notifications / Reconciliation workers (see docs/adr/0002).
 *  - richer notifications, settlement files and reconciliation differences.
 *  - seed data: system account, billers, services, biller payable wallets and
 *    the business rules of brief section 2.6 (kept in system_configs, not code).
 */
export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE outbox_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      topic VARCHAR(40) NOT NULL,
      event_type VARCHAR(60) NOT NULL,
      aggregate_id VARCHAR(80),
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED')),
      attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      last_error TEXT,
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      processed_at TIMESTAMPTZ
    );

    CREATE INDEX idx_outbox_pending
      ON outbox_events(topic, available_at)
      WHERE status = 'PENDING';

    -- History rows written in the same transaction share a timestamp; seq keeps their order.
    ALTER TABLE payment_state_changes ADD COLUMN seq BIGSERIAL;

    ALTER TABLE accounts ADD COLUMN email VARCHAR(160);

    ALTER TABLE audit_logs ADD COLUMN metadata JSONB;

    ALTER TABLE notifications DROP CONSTRAINT notifications_channel_check;
    ALTER TABLE notifications
      ADD CONSTRAINT notifications_channel_check
      CHECK (channel IN ('SMS', 'PUSH', 'EMAIL'));
    ALTER TABLE notifications ADD COLUMN message TEXT NOT NULL DEFAULT '';
    ALTER TABLE notifications ADD COLUMN last_error TEXT;
    ALTER TABLE notifications ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    CREATE UNIQUE INDEX uq_notification_per_event_channel
      ON notifications(payment_id, type, channel)
      WHERE payment_id IS NOT NULL;

    ALTER TABLE settlement_files ADD COLUMN source_name VARCHAR(200);
    ALTER TABLE settlement_files ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'RECEIVED'
      CHECK (status IN ('RECEIVED', 'PROCESSED', 'FAILED'));
    ALTER TABLE settlement_files ADD COLUMN row_count INT NOT NULL DEFAULT 0;
    ALTER TABLE settlement_files ADD COLUMN processed_at TIMESTAMPTZ;

    ALTER TABLE reconciliation_differences ADD COLUMN payment_reference VARCHAR(64);
    ALTER TABLE reconciliation_differences ADD COLUMN details JSONB NOT NULL DEFAULT '{}'::jsonb;

    ALTER TABLE billers ADD COLUMN category VARCHAR(30);

    -- Reserved system account that owns the platform wallets.
    INSERT INTO accounts (name, phone, password_hash, role)
    VALUES ('PayLink System', 'SYSTEM_INTERNAL', '!locked-system-account!', 'SYSTEM')
    ON CONFLICT (phone) DO NOTHING;

    INSERT INTO wallets (account_id, kind)
    SELECT id, 'EXTERNAL_FUNDING' FROM accounts WHERE phone = 'SYSTEM_INTERNAL'
    ON CONFLICT (kind) WHERE kind = 'EXTERNAL_FUNDING' DO NOTHING;

    INSERT INTO wallets (account_id, kind)
    SELECT id, 'PLATFORM_REVENUE' FROM accounts WHERE phone = 'SYSTEM_INTERNAL'
    ON CONFLICT (kind) WHERE kind = 'PLATFORM_REVENUE' DO NOTHING;

    INSERT INTO billers (code, name, protocol, category, active) VALUES
      ('ELECTRO_CO', 'ElectroCo', 'REST_JSON', 'ELECTRICITY', TRUE),
      ('AQUA_CO', 'AquaCo', 'SOAP_XML', 'WATER', TRUE),
      ('TOPUP_NET', 'TopUpNet', 'REST_ASYNC', 'MOBILE', TRUE),
      ('NET_CO', 'NetCo', 'BATCH_CSV', 'INTERNET', TRUE)
    ON CONFLICT (code) DO NOTHING;

    INSERT INTO biller_services
      (biller_id, code, category, min_amount_piasters, max_amount_piasters, require_exact_amount, input_fields)
    SELECT b.id, s.code, s.category, 500, 1000000, s.exact, s.fields::jsonb
    FROM billers b
    JOIN (VALUES
      ('ELECTRO_CO', 'ELEC_BILL', 'ELECTRICITY', FALSE,
        '{"meterNumber": {"label": "Meter number", "pattern": "^[0-9]{6,12}$", "required": true}}'),
      ('AQUA_CO', 'WATER_BILL', 'WATER', TRUE,
        '{"accountNumber": {"label": "Water account number", "pattern": "^[0-9]{6,12}$", "required": true}}'),
      ('TOPUP_NET', 'MOBILE_TOPUP', 'MOBILE', FALSE,
        '{"phoneNumber": {"label": "Mobile number", "pattern": "^01[0-9]{9}$", "required": true}}'),
      ('NET_CO', 'INTERNET_BILL', 'INTERNET', FALSE,
        '{"subscriberId": {"label": "Subscriber ID", "pattern": "^[A-Z0-9-]{4,20}$", "required": true}}')
    ) AS s(biller_code, code, category, exact, fields) ON s.biller_code = b.code
    ON CONFLICT (biller_id, code) DO NOTHING;

    INSERT INTO wallets (account_id, biller_id, kind)
    SELECT a.id, b.id, 'BILLER_PAYABLE'
    FROM billers b CROSS JOIN accounts a
    WHERE a.phone = 'SYSTEM_INTERNAL'
    ON CONFLICT (biller_id) WHERE kind = 'BILLER_PAYABLE' DO NOTHING;

    INSERT INTO system_configs (config_key, config_value) VALUES
      ('fee_rules', '{
        "byCategory": {
          "ELECTRICITY": {"type": "FIXED", "feePiasters": "250"},
          "WATER": {"type": "FIXED", "feePiasters": "250"},
          "MOBILE": {"type": "PERCENTAGE", "rateBps": 150, "minFeePiasters": "100"},
          "INTERNET": {"type": "TIERED", "tiers": [
            {"upToPiasters": "20000", "feePiasters": "200"},
            {"upToPiasters": null, "feePiasters": "400"}
          ]}
        },
        "agentCommissionBps": 4000,
        "promotion": null
      }'::jsonb),
      ('limits', '{
        "minPaymentPiasters": "500",
        "maxPaymentPiasters": "1000000",
        "dailyLimitBasicPiasters": "500000",
        "dailyLimitVerifiedPiasters": "3000000",
        "velocityMaxPayments": 5,
        "velocityWindowMs": 60000,
        "velocityBlockMs": 600000
      }'::jsonb),
      ('notification_retry', '{"maxRetries": 3, "delaysMs": [30000, 60000, 120000]}'::jsonb)
    ON CONFLICT (config_key) DO NOTHING;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS outbox_events;
    DELETE FROM system_configs WHERE config_key IN ('fee_rules', 'limits', 'notification_retry');
    ALTER TABLE billers DROP COLUMN IF EXISTS category;
    ALTER TABLE reconciliation_differences DROP COLUMN IF EXISTS details;
    ALTER TABLE reconciliation_differences DROP COLUMN IF EXISTS payment_reference;
    ALTER TABLE settlement_files DROP COLUMN IF EXISTS processed_at;
    ALTER TABLE settlement_files DROP COLUMN IF EXISTS row_count;
    ALTER TABLE settlement_files DROP COLUMN IF EXISTS status;
    ALTER TABLE settlement_files DROP COLUMN IF EXISTS source_name;
    DROP INDEX IF EXISTS uq_notification_per_event_channel;
    ALTER TABLE notifications DROP COLUMN IF EXISTS created_at;
    ALTER TABLE notifications DROP COLUMN IF EXISTS last_error;
    ALTER TABLE notifications DROP COLUMN IF EXISTS message;
    ALTER TABLE audit_logs DROP COLUMN IF EXISTS metadata;
    ALTER TABLE accounts DROP COLUMN IF EXISTS email;
    ALTER TABLE payment_state_changes DROP COLUMN IF EXISTS seq;
  `);
};
