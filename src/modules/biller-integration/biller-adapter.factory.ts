import { Injectable } from '@nestjs/common';
import { ConfigService } from '../../shared/config.service.js';
import type { BillerAdapter } from './biller-adapter.interface.js';
import { AquaCoAdapter } from './adapters/aquaco.adapter.js';
import { ElectroCoAdapter } from './adapters/electroco.adapter.js';
import { TopUpNetAdapter } from './adapters/topupnet.adapter.js';

export type BillerAdapterConstructor = (
  configService: ConfigService,
) => BillerAdapter;

/**
 * Factory pattern resolving biller adapters by biller code.
 * Adding a new biller requires registering a new adapter + config entry without editing existing modules.
 */
@Injectable()
export class BillerAdapterFactory {
  private readonly registry = new Map<string, BillerAdapter>();

  constructor(private readonly configService: ConfigService) {
    this.register(new ElectroCoAdapter(this.configService));
    this.register(new AquaCoAdapter(this.configService));
    this.register(new TopUpNetAdapter(this.configService));
  }

  register(adapter: BillerAdapter): void {
    this.registry.set(adapter.billerCode.trim().toUpperCase(), adapter);
  }

  forBiller(code: string): BillerAdapter {
    const normalized = code.trim().toUpperCase();
    const adapter = this.registry.get(normalized);
    if (!adapter) {
      throw new Error(`No BillerAdapter registered for biller "${normalized}"`);
    }
    return adapter;
  }

  listRegisteredCodes(): string[] {
    return [...this.registry.keys()].sort();
  }
}
