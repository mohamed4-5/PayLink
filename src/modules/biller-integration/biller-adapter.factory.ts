import type { BillerAdapter } from './biller-adapter.js';
import type { BillerIntegrationConfig } from './biller-integration.config.js';
import { AquaCoAdapter } from './adapters/aquaco.adapter.js';
import { ElectroCoV1Adapter } from './adapters/electroco-v1.adapter.js';
import { ElectroCoV2Adapter } from './adapters/electroco-v2.adapter.js';
import { NetCoBatchAdapter } from './adapters/netco.adapter.js';
import { TopUpNetAdapter } from './adapters/topupnet.adapter.js';

type AdapterCreator = (config: BillerIntegrationConfig) => BillerAdapter;

/**
 * Pattern: Factory. The only place that knows which class serves which biller.
 * Adding a biller = one new adapter file + one line here + catalog/config rows
 * (hard case 8). ElectroCo v1/v2 is chosen by configuration (change request).
 */
export const ADAPTER_CREATORS: Readonly<Record<string, AdapterCreator>> = {
  ELECTRO_CO: (c) =>
    c.electroCoApiVersion === 'v2'
      ? new ElectroCoV2Adapter(c.electroCoBaseUrl, c.electroCoV2Secret)
      : new ElectroCoV1Adapter(c.electroCoBaseUrl),
  AQUA_CO: (c) => new AquaCoAdapter(c.aquaCoBaseUrl),
  TOPUP_NET: (c) =>
    new TopUpNetAdapter(
      c.topUpNetBaseUrl,
      `${c.callbackBaseUrl}/payments/callbacks/TOPUP_NET?token=${encodeURIComponent(c.callbackToken)}`,
    ),
  NET_CO: () => new NetCoBatchAdapter(),
};

export class BillerAdapterFactory {
  private readonly cache = new Map<string, BillerAdapter>();

  constructor(
    private readonly config: BillerIntegrationConfig,
    private readonly creators: Readonly<
      Record<string, AdapterCreator>
    > = ADAPTER_CREATORS,
  ) {}

  /** Plug-in point: registers the adapter of a newly added biller. */
  register(adapter: BillerAdapter): void {
    this.cache.set(adapter.billerCode, adapter);
  }

  supportedBillers(): string[] {
    return Object.keys(this.creators);
  }

  get(billerCode: string): BillerAdapter {
    const cached = this.cache.get(billerCode);
    if (cached) return cached;
    const create = this.creators[billerCode];
    if (!create)
      throw new Error(`No integration adapter for biller ${billerCode}`);
    const adapter = create(this.config);
    this.cache.set(billerCode, adapter);
    return adapter;
  }
}
