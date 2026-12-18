export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    INSERT INTO system_configs (config_key, config_value)
    VALUES
      ('limits', '{"singleMinPiasters":"500","singleMaxPiasters":"1000000","dailyBasicPiasters":"500000","dailyVerifiedPiasters":"3000000","timezone":"Africa/Cairo"}'::jsonb),
      ('velocity', '{"maxAttempts":5,"windowSeconds":60,"blockDurationMinutes":10}'::jsonb),
      ('fee_rules', '{"ELECTRICITY":{"fixedFeePiasters":"250"},"WATER":{"fixedFeePiasters":"250"},"TOPUP":{"rateBps":150,"minFeePiasters":"100"},"INTERNET":{"tierThresholdPiasters":"20000","lowTierFeePiasters":"200","highTierFeePiasters":"400"}}'::jsonb),
      ('promotion', '{"enabled":false,"billerCode":"ELECTROCO","startAt":"2026-01-01T00:00:00.000Z","endAt":"2026-01-31T23:59:59.999Z"}'::jsonb),
      ('agent_commission_bps', '4000'::jsonb),
      ('biller_timeout_ms', '10000'::jsonb),
      ('unknown_retry_delays_ms', '[60000,300000,900000]'::jsonb),
      ('notification_max_retries', '3'::jsonb),
      ('idempotency_ttl_hours', '24'::jsonb),
      ('topup_fee', '{"rate_bps":150,"min_fee_piasters":"100"}'::jsonb),
      ('topup_declined_card_numbers', '["0000000000000000"]'::jsonb),
      ('billers_registry', '{"ELECTROCO":{"baseUrl":"http://electroco:4001","timeoutMs":10000,"apiVersion":"v2","signingSecret":"electroco-dev-hmac-secret-2026"},"AQUACO":{"baseUrl":"http://aquaco:4002","timeoutMs":10000},"TOPUPNET":{"baseUrl":"http://topupnet:4003","timeoutMs":10000}}'::jsonb)
    ON CONFLICT (config_key) DO NOTHING;

    INSERT INTO accounts (id, name, phone, password_hash, role, verification_level, status)
    VALUES (
      '00000000-0000-4000-8000-000000000999',
      'PayLink System',
      'SYSTEM_INTERNAL',
      '$2b$12$placeholderhashdonotloginwithsystemaccount123456789012345',
      'SYSTEM',
      'VERIFIED',
      'ACTIVE'
    )
    ON CONFLICT (phone) DO NOTHING;

    INSERT INTO billers (id, code, name, protocol, active)
    VALUES
      ('00000000-0000-4000-8000-000000000001', 'ELECTROCO', 'ElectroCo Electricity', 'REST_JSON', TRUE),
      ('00000000-0000-4000-8000-000000000002', 'AQUACO', 'AquaCo Water', 'SOAP_XML', TRUE),
      ('00000000-0000-4000-8000-000000000003', 'TOPUPNET', 'TopUpNet Mobile', 'REST_JSON_ASYNC', TRUE)
    ON CONFLICT (code) DO NOTHING;

    INSERT INTO biller_services (id, biller_id, code, category, min_amount_piasters, max_amount_piasters, require_exact_amount, input_fields, active)
    VALUES
      ('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000001', 'ELECTRICITY', 'ELECTRICITY', 500, 1000000, FALSE, '[{"name":"meterNumber","label":"Meter Number","type":"string","required":true,"pattern":"^[0-9]{6,14}$"}]'::jsonb, TRUE),
      ('00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000002', 'WATER', 'WATER', 500, 1000000, TRUE, '[{"name":"accountNumber","label":"Water Account Number","type":"string","required":true,"pattern":"^[A-Z0-9-]{5,20}$"}]'::jsonb, TRUE),
      ('00000000-0000-4000-8000-000000000103', '00000000-0000-4000-8000-000000000003', 'MOBILE_TOPUP', 'TOPUP', 500, 1000000, FALSE, '[{"name":"phoneNumber","label":"Mobile Number","type":"string","required":true,"pattern":"^01[0125][0-9]{8}$"}]'::jsonb, TRUE)
    ON CONFLICT (biller_id, code) DO NOTHING;

    INSERT INTO wallets (account_id, biller_id, kind, currency)
    SELECT a.id, b.id, 'BILLER_PAYABLE', 'EGP'
    FROM accounts a
    CROSS JOIN billers b
    WHERE a.phone = 'SYSTEM_INTERNAL'
      AND b.code IN ('ELECTROCO', 'AQUACO', 'TOPUPNET')
    ON CONFLICT (biller_id) WHERE kind = 'BILLER_PAYABLE' DO NOTHING;

    INSERT INTO wallets (account_id, kind, currency)
    SELECT id, 'PLATFORM_REVENUE', 'EGP' FROM accounts WHERE phone = 'SYSTEM_INTERNAL'
    ON CONFLICT (kind) WHERE kind = 'PLATFORM_REVENUE' DO NOTHING;

    INSERT INTO wallets (account_id, kind, currency)
    SELECT id, 'EXTERNAL_FUNDING', 'EGP' FROM accounts WHERE phone = 'SYSTEM_INTERNAL'
    ON CONFLICT (kind) WHERE kind = 'EXTERNAL_FUNDING' DO NOTHING;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DELETE FROM wallets WHERE kind = 'BILLER_PAYABLE' AND biller_id IN (
      SELECT id FROM billers WHERE code IN ('ELECTROCO', 'AQUACO', 'TOPUPNET')
    );
    DELETE FROM biller_services WHERE code IN ('ELECTRICITY', 'WATER', 'MOBILE_TOPUP');
    DELETE FROM billers WHERE code IN ('ELECTROCO', 'AQUACO', 'TOPUPNET');
  `);
};
