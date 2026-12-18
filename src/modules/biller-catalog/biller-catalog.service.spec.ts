import { describe, expect, it } from 'vitest';
import { AuditService } from '../../shared/audit.service.js';
import { BillerCatalogService } from './biller-catalog.service.js';

describe('BillerCatalogService', () => {
  it('lists seeded active billers with required input fields', async () => {
    const audit = new AuditService();
    const catalog = new BillerCatalogService(undefined, audit);
    const billers = await catalog.listBillers();
    expect(billers.map((b) => b.code)).toEqual(['AQUACO', 'ELECTROCO', 'TOPUPNET']);
    const aquaco = billers.find((b) => b.code === 'AQUACO');
    expect(aquaco?.services[0].requireExactAmount).toBe(true);
    expect(aquaco?.services[0].inputFields[0].name).toBe('accountNumber');
  });

  it('supports admin add, edit, disable billers and services with audit entries', async () => {
    const audit = new AuditService();
    const catalog = new BillerCatalogService(undefined, audit);

    await catalog.addBiller(
      { code: 'GASCO', name: 'GasCo', protocol: 'REST_JSON' },
      'admin-1',
    );
    await catalog.addService(
      'GASCO',
      {
        code: 'GAS_BILL',
        category: 'ELECTRICITY',
        minAmountPiasters: '500',
        maxAmountPiasters: '500000',
      },
      'admin-1',
    );
    expect((await catalog.findService('GASCO', 'GAS_BILL'))?.isActive).toBe(true);

    await catalog.updateBiller('GASCO', { active: false }, 'admin-1');
    expect((await catalog.findService('GASCO', 'GAS_BILL'))?.isActive).toBe(false);
    expect((await catalog.listBillers(false)).some((b) => b.code === 'GASCO')).toBe(false);
    expect((await catalog.listBillers(true)).some((b) => b.code === 'GASCO')).toBe(true);

    await catalog.updateService('ELECTROCO', 'ELECTRICITY', { active: false }, 'admin-1');
    expect((await catalog.findService('ELECTROCO', 'ELECTRICITY'))?.isActive).toBe(false);

    const logs = await audit.list(10);
    expect(logs.length).toBe(4);
  });
});
