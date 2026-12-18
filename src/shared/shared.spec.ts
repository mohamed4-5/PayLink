import { describe, expect, it } from 'vitest';
import { AuditService } from './audit.service.js';
import { ConfigService } from './config.service.js';

describe('ConfigService & AuditService (in-memory fallback)', () => {
  it('returns configured defaults and allows updates without redeploy', async () => {
    const config = new ConfigService();
    const limits = await config.get<{ dailyBasicPiasters: string }>('limits');
    expect(limits.dailyBasicPiasters).toBe('500000');

    await config.set('agent_commission_bps', 4500);
    expect(await config.get<number>('agent_commission_bps')).toBe(4500);

    const all = await config.listAll();
    expect(all.some((e) => e.key === 'fee_rules')).toBe(true);
    await expect(config.get('does_not_exist')).rejects.toThrow();
  });

  it('appends audit records in reverse chronological listing', async () => {
    const audit = new AuditService();
    await audit.record({
      actorAccountId: 'acc-1',
      action: 'TEST_FIRST',
      targetType: 'WALLET',
      targetId: 'wal-1',
      reason: 'first',
    });
    await audit.record({
      actorAccountId: 'acc-2',
      action: 'TEST_SECOND',
      targetType: 'PAYMENT',
      targetId: 'pay-1',
      reason: 'second',
    });

    const entries = await audit.list(10);
    expect(entries).toHaveLength(2);
    expect(entries[0].action).toBe('TEST_SECOND');
    expect(entries[1].action).toBe('TEST_FIRST');
  });
});
