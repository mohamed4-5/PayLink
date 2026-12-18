import { describe, expect, it } from 'vitest';
import { ConfigService } from '../../shared/config.service.js';
import { Money } from '../../shared/money.js';
import {
  FeeService,
  FixedFeeStrategy,
  PercentageFeeStrategy,
  PromotionFeeStrategy,
  TieredFeeStrategy,
} from './fee.service.js';

describe('Fees and Commissions (Strategy pattern)', () => {
  it('FixedFeeStrategy returns configured fixed fee', () => {
    const strategy = new FixedFeeStrategy(Money.egp('2.50'));
    expect(strategy.fee(Money.egp('10')).toPiasters()).toBe(250n);
    expect(strategy.fee(Money.egp('5000')).toPiasters()).toBe(250n);
  });

  it('PercentageFeeStrategy rounds half-up and enforces minimum fee', () => {
    const strategy = new PercentageFeeStrategy(150, Money.egp('1.00')); // 1.5%, min 1 EGP
    // 1.5% of 10 EGP = 0.15 EGP -> min 1.00 EGP (100 piasters)
    expect(strategy.fee(Money.egp('10')).toPiasters()).toBe(100n);
    // 1.5% of 100 EGP = 1.50 EGP (150 piasters)
    expect(strategy.fee(Money.egp('100')).toPiasters()).toBe(150n);
    // 1.5% of 101.00 EGP (10100 piasters) = 151.5 -> rounds half-up to 152 piasters
    expect(strategy.fee(Money.egp('101')).toPiasters()).toBe(152n);
  });

  it('TieredFeeStrategy charges low tier up to threshold and high tier above', () => {
    const strategy = new TieredFeeStrategy(
      Money.egp('200'),
      Money.egp('2.00'),
      Money.egp('4.00'),
    );
    expect(strategy.fee(Money.egp('100')).toPiasters()).toBe(200n);
    expect(strategy.fee(Money.egp('200')).toPiasters()).toBe(200n);
    expect(strategy.fee(Money.egp('200.01')).toPiasters()).toBe(400n);
  });

  it('PromotionFeeStrategy returns zero during active window for chosen biller', () => {
    const promo = new PromotionFeeStrategy(
      new FixedFeeStrategy(Money.egp('2.50')),
      {
        enabled: true,
        billerCode: 'ELECTROCO',
        startAt: '2026-12-01T00:00:00.000Z',
        endAt: '2026-12-31T23:59:59.999Z',
      },
    );
    expect(
      promo.fee(Money.egp('100'), 'ELECTROCO', new Date('2026-12-18T10:00:00Z')).toPiasters(),
    ).toBe(0n);
    expect(
      promo.fee(Money.egp('100'), 'AQUACO', new Date('2026-12-18T10:00:00Z')).toPiasters(),
    ).toBe(250n);
    expect(
      promo.fee(Money.egp('100'), 'ELECTROCO', new Date('2027-01-01T00:00:00Z')).toPiasters(),
    ).toBe(250n);
  });

  it('FeeService quotes fee, total, and 40% agent commission from ConfigService', async () => {
    const config = new ConfigService();
    const feeService = new FeeService(config);

    // Electricity fixed 2.50 EGP, agent gets 40% = 1.00 EGP (100 piasters)
    const elec = await feeService.quote({
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      hasAgent: true,
      at: new Date('2026-12-18T10:00:00Z'),
    });
    expect(elec.feePiasters).toBe(250n);
    expect(elec.totalPiasters).toBe(10250n);
    expect(elec.commissionPiasters).toBe(100n);

    // Promotion active -> fee = 0, commission = 0 even for agent
    await config.set('promotion', {
      enabled: true,
      billerCode: 'ELECTROCO',
      startAt: '2026-12-01T00:00:00.000Z',
      endAt: '2026-12-31T23:59:59.999Z',
    });
    const promoQuote = await feeService.quote({
      billerCode: 'ELECTROCO',
      serviceCode: 'ELECTRICITY',
      amountPiasters: 10000n,
      hasAgent: true,
      at: new Date('2026-12-18T10:00:00Z'),
    });
    expect(promoQuote.feePiasters).toBe(0n);
    expect(promoQuote.commissionPiasters).toBe(0n);
    expect(promoQuote.totalPiasters).toBe(10000n);
  });
});
