export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(120) NOT NULL,
      phone VARCHAR(30) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL CHECK (
        role IN ('CUSTOMER', 'AGENT', 'SUPPORT', 'ADMIN', 'FINANCE', 'SYSTEM')
      ),
      verification_level VARCHAR(20) NOT NULL DEFAULT 'BASIC'
        CHECK (verification_level IN ('BASIC', 'VERIFIED')),
      status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'BLOCKED')),
      blocked_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE billers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      code VARCHAR(40) NOT NULL UNIQUE,
      name VARCHAR(120) NOT NULL,
      protocol VARCHAR(30) NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE
    );

    CREATE TABLE wallets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      biller_id UUID REFERENCES billers(id) ON DELETE RESTRICT,
      kind VARCHAR(20) NOT NULL CHECK (
        kind IN ('USER', 'BILLER_PAYABLE', 'PLATFORM_REVENUE', 'EXTERNAL_FUNDING')
      ),
      currency VARCHAR(10) NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

      CHECK (
        (kind = 'BILLER_PAYABLE' AND biller_id IS NOT NULL)
        OR
        (kind <> 'BILLER_PAYABLE' AND biller_id IS NULL)
      )
    );

    CREATE UNIQUE INDEX uq_wallet_user_account
      ON wallets(account_id)
      WHERE kind = 'USER';

    CREATE UNIQUE INDEX uq_wallet_biller_payable
      ON wallets(biller_id)
      WHERE kind = 'BILLER_PAYABLE';

    CREATE UNIQUE INDEX uq_wallet_platform_revenue
      ON wallets(kind)
      WHERE kind = 'PLATFORM_REVENUE';

    CREATE UNIQUE INDEX uq_wallet_external_funding
      ON wallets(kind)
      WHERE kind = 'EXTERNAL_FUNDING';

    -- Validate wallet ownership according to account role.
    CREATE FUNCTION validate_wallet_owner()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    DECLARE
      owner_role VARCHAR(20);
    BEGIN
      SELECT role
      INTO owner_role
      FROM accounts
      WHERE id = NEW.account_id;

      IF NEW.kind IN (
        'BILLER_PAYABLE',
        'PLATFORM_REVENUE',
        'EXTERNAL_FUNDING'
      ) AND owner_role IS DISTINCT FROM 'SYSTEM' THEN
        RAISE EXCEPTION
          'System wallet type % must belong to a SYSTEM account.',
          NEW.kind;
      END IF;

      IF NEW.kind = 'USER'
        AND (
          owner_role IS NULL
          OR owner_role NOT IN ('CUSTOMER', 'AGENT')
        )
      THEN
        RAISE EXCEPTION
          'USER wallet must belong to a CUSTOMER or AGENT account.';
      END IF;

      RETURN NEW;
    END;
    $$;

    CREATE TRIGGER wallets_owner_validation
    BEFORE INSERT OR UPDATE OF account_id, kind ON wallets
    FOR EACH ROW
    EXECUTE FUNCTION validate_wallet_owner();

    CREATE TABLE biller_services (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      biller_id UUID NOT NULL REFERENCES billers(id) ON DELETE RESTRICT,
      code VARCHAR(50) NOT NULL,
      category VARCHAR(30) NOT NULL,
      min_amount_piasters BIGINT NOT NULL CHECK (min_amount_piasters >= 0),
      max_amount_piasters BIGINT NOT NULL CHECK (max_amount_piasters >= min_amount_piasters),
      require_exact_amount BOOLEAN NOT NULL DEFAULT FALSE,
      input_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      UNIQUE (biller_id, code)
    );

    CREATE TABLE payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reference VARCHAR(64) NOT NULL UNIQUE,
      biller_reference VARCHAR(80),
      customer_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      agent_account_id UUID REFERENCES accounts(id) ON DELETE RESTRICT,
      biller_service_id UUID NOT NULL REFERENCES biller_services(id) ON DELETE RESTRICT,
      bill_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
      state VARCHAR(20) NOT NULL CHECK (
        state IN (
          'INITIATED',
          'FUNDS_HELD',
          'SENT_TO_BILLER',
          'COMPLETED',
          'FAILED',
          'UNKNOWN',
          'REJECTED',
          'REFUNDED'
        )
      ),
      amount_piasters BIGINT NOT NULL CHECK (amount_piasters > 0),
      fee_piasters BIGINT NOT NULL DEFAULT 0 CHECK (fee_piasters >= 0),
      commission_piasters BIGINT NOT NULL DEFAULT 0 CHECK (commission_piasters >= 0),
      total_piasters BIGINT GENERATED ALWAYS AS (
        amount_piasters + fee_piasters
      ) STORED,
      failure_reason TEXT,
      retry_attempt SMALLINT NOT NULL DEFAULT 0 CHECK (retry_attempt >= 0),
      next_retry_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_payments_customer_created
      ON payments(customer_account_id, created_at DESC);

    CREATE INDEX idx_payments_state_retry
      ON payments(state, next_retry_at)
      WHERE state = 'UNKNOWN';

    CREATE INDEX idx_payments_agent
      ON payments(agent_account_id)
      WHERE agent_account_id IS NOT NULL;

    CREATE TABLE payment_state_changes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
      from_state VARCHAR(20),
      to_state VARCHAR(20) NOT NULL,
      reason TEXT,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_payment_state_changes_history
      ON payment_state_changes(payment_id, changed_at);

    CREATE TABLE refund_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
      requested_by UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      decided_by UUID REFERENCES accounts(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ
    );

    CREATE UNIQUE INDEX uq_approved_refund_per_payment
      ON refund_requests(payment_id)
      WHERE status = 'APPROVED';

    CREATE INDEX idx_refund_requests_pending
      ON refund_requests(status, created_at)
      WHERE status = 'PENDING';

    CREATE TABLE idempotency_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      idem_key VARCHAR(120) NOT NULL,
      request_hash VARCHAR(128) NOT NULL,
      payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (account_id, idem_key),
      CHECK (expires_at > created_at)
    );

    CREATE INDEX idx_idempotency_expiry
      ON idempotency_keys(expires_at);

    CREATE TABLE notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
      recipient_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      type VARCHAR(20) NOT NULL,
      channel VARCHAR(20) NOT NULL CHECK (channel IN ('SMS', 'PUSH')),
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'SENT', 'UNDELIVERED')),
      attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_attempt_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_notifications_retry
      ON notifications(status, next_attempt_at)
      WHERE status = 'PENDING';

    CREATE TABLE ledger_entries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
      group_id UUID NOT NULL,
      payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
      refund_request_id UUID REFERENCES refund_requests(id) ON DELETE RESTRICT,
      entry_type VARCHAR(30) NOT NULL CHECK (
        entry_type IN (
          'TOP_UP',
          'HOLD',
          'CHARGE',
          'FEE',
          'RELEASE',
          'COMMISSION',
          'COMMISSION_REVERSAL',
          'REFUND'
        )
      ),
      bucket VARCHAR(20) NOT NULL CHECK (bucket IN ('AVAILABLE', 'HELD')),
      amount_piasters BIGINT NOT NULL CHECK (amount_piasters <> 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_ledger_wallet_created
      ON ledger_entries(wallet_id, created_at DESC);

    CREATE INDEX idx_ledger_group
      ON ledger_entries(group_id);

    CREATE INDEX idx_ledger_payment
      ON ledger_entries(payment_id)
      WHERE payment_id IS NOT NULL;

    CREATE TABLE settlement_files (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      biller_id UUID NOT NULL REFERENCES billers(id) ON DELETE RESTRICT,
      file_date DATE NOT NULL,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE settlement_file_rows (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      settlement_file_id UUID NOT NULL REFERENCES settlement_files(id) ON DELETE RESTRICT,
      payment_reference VARCHAR(64) NOT NULL,
      biller_reference VARCHAR(80),
      amount_piasters BIGINT NOT NULL CHECK (amount_piasters >= 0),
      status_in_file VARCHAR(20) NOT NULL
    );

    CREATE INDEX idx_settlement_rows_reference
      ON settlement_file_rows(payment_reference);

    CREATE TABLE reconciliation_differences (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      settlement_file_id UUID NOT NULL REFERENCES settlement_files(id) ON DELETE RESTRICT,
      settlement_file_row_id UUID REFERENCES settlement_file_rows(id) ON DELETE RESTRICT,
      payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
      diff_type VARCHAR(30) NOT NULL,
      status VARCHAR(20) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (
        settlement_file_row_id IS NOT NULL OR payment_id IS NOT NULL
      )
    );

    CREATE TABLE audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_account_id UUID REFERENCES accounts(id) ON DELETE RESTRICT,
      action VARCHAR(80) NOT NULL,
      target_type VARCHAR(60),
      target_id VARCHAR(80),
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_audit_logs_created
      ON audit_logs(created_at DESC);

    CREATE TABLE system_configs (
      config_key VARCHAR(80) PRIMARY KEY,
      config_value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- Prevent updates and deletes on immutable financial records.
    CREATE FUNCTION prevent_immutable_record_change()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION
        'Table % is append-only. Operation % is not allowed.',
        TG_TABLE_NAME,
        TG_OP;
    END;
    $$;

    CREATE TRIGGER ledger_entries_append_only
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW
    EXECUTE FUNCTION prevent_immutable_record_change();

    CREATE TRIGGER audit_logs_append_only
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW
    EXECUTE FUNCTION prevent_immutable_record_change();

    -- Every ledger group must balance to zero at transaction commit.
    CREATE FUNCTION check_ledger_group_balance()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    DECLARE
      group_total NUMERIC;
    BEGIN
      SELECT COALESCE(SUM(amount_piasters), 0)
      INTO group_total
      FROM ledger_entries
      WHERE group_id = NEW.group_id;

      IF group_total <> 0 THEN
        RAISE EXCEPTION
          'Ledger group % is not balanced. Total: % piasters.',
          NEW.group_id,
          group_total
          USING ERRCODE = '23514';
      END IF;

      RETURN NULL;
    END;
    $$;

    CREATE CONSTRAINT TRIGGER ledger_group_must_balance
    AFTER INSERT ON ledger_entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION check_ledger_group_balance();
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS system_configs;
    DROP TABLE IF EXISTS audit_logs;
    DROP TABLE IF EXISTS reconciliation_differences;
    DROP TABLE IF EXISTS settlement_file_rows;
    DROP TABLE IF EXISTS settlement_files;
    DROP TABLE IF EXISTS ledger_entries;
    DROP TABLE IF EXISTS notifications;
    DROP TABLE IF EXISTS idempotency_keys;
    DROP TABLE IF EXISTS refund_requests;
    DROP TABLE IF EXISTS payment_state_changes;
    DROP TABLE IF EXISTS payments;
    DROP TABLE IF EXISTS biller_services;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS billers;
    DROP TABLE IF EXISTS accounts;

    DROP FUNCTION IF EXISTS check_ledger_group_balance();
    DROP FUNCTION IF EXISTS prevent_immutable_record_change();
    DROP FUNCTION IF EXISTS validate_wallet_owner();
  `);
};