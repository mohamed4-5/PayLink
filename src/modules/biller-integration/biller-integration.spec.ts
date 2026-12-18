import { describe, expect, it } from 'vitest';
import { BillerAdapterFactory } from './biller-adapter.factory.js';
import { billerConfigFromEnv } from './biller-integration.config.js';
import {
  BillerGatewayService,
  CallbackAuthError,
} from './biller-gateway.service.js';
import { ElectroCoV1Adapter } from './adapters/electroco-v1.adapter.js';
import { ElectroCoV2Adapter } from './adapters/electroco-v2.adapter.js';

describe('biller integration configuration and factory', () => {
  it('reads defaults and validates the ElectroCo version', () => {
    const c = billerConfigFromEnv({ MOCK_BILLERS_URL: 'http://m' });
    expect(c.electroCoBaseUrl).toBe('http://m/electroco');
    expect(c.electroCoApiVersion).toBe('v2');
    expect(() =>
      billerConfigFromEnv({ ELECTROCO_API_VERSION: 'v3' }),
    ).toThrow();
  });

  it('chooses the ElectroCo adapter version from configuration', () => {
    expect(
      new BillerAdapterFactory(
        billerConfigFromEnv({ ELECTROCO_API_VERSION: 'v1' }),
      ).get('ELECTRO_CO'),
    ).toBeInstanceOf(ElectroCoV1Adapter);
    expect(
      new BillerAdapterFactory(
        billerConfigFromEnv({ ELECTROCO_API_VERSION: 'v2' }),
      ).get('ELECTRO_CO'),
    ).toBeInstanceOf(ElectroCoV2Adapter);
  });

  it('caches adapters, lists supported billers and refuses unknown billers', () => {
    const f = new BillerAdapterFactory(billerConfigFromEnv({}));
    expect(f.get('AQUA_CO')).toBe(f.get('AQUA_CO'));
    expect(f.supportedBillers()).toEqual([
      'ELECTRO_CO',
      'AQUA_CO',
      'TOPUP_NET',
      'NET_CO',
    ]);
    expect(() => f.get('GAS_CO')).toThrow(/No integration adapter/);
  });
});

describe('BillerGatewayService callbacks', () => {
  const gateway = new BillerGatewayService();
  it('refuses a wrong token', () => {
    expect(() => gateway.translateCallback('TOPUP_NET', 'nope', {})).toThrow(
      CallbackAuthError,
    );
  });
  it('uses the adapter translation, or the canonical body for other billers', () => {
    expect(
      gateway.translateCallback('TOPUP_NET', 'dev-callback-token', {
        ref: 'P',
        status: 'success',
      }).status,
    ).toBe('PAID');
    expect(
      gateway.translateCallback('ELECTRO_CO', 'dev-callback-token', {
        reference: 'P',
        status: 'FAILED',
        reason: 'x',
      }),
    ).toEqual({
      reference: 'P',
      status: 'FAILED',
      reason: 'x',
    });
  });
});
