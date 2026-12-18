import {
  DynamicModule,
  FactoryProvider,
  Injectable,
  InjectionToken,
  Module,
  ModuleMetadata,
  Provider,
  Type,
} from '@nestjs/common';
import {
  FakeClockPort,
  InMemoryAuditPort,
  InMemoryBillerCatalogPort,
  InMemoryBillerGatewayPort,
  InMemoryFeePort,
  InMemoryFraudCheckPort,
  InMemoryIdempotencyPort,
  InMemoryNotificationPort,
  InMemoryPaymentRepositoryPort,
  InMemoryTransactionPort,
  InMemoryWalletPort,
} from './fakes/in-memory-ports.js';
import { PaymentController } from './payment.controller.js';
import { PaymentOrchestrator } from './payment-orchestrator.js';
import { PaymentRecoveryService } from './payment-recovery.service.js';
import { PaymentStateMachine } from './payment-state-machine.js';
import {
  AUDIT_PORT,
  BILLER_CATALOG_PORT,
  BILLER_GATEWAY_PORT,
  CLOCK_PORT,
  DEFAULT_PAYMENT_PROCESSING_CONFIG,
  FEE_PORT,
  FRAUD_CHECK_PORT,
  IDEMPOTENCY_PORT,
  NOTIFICATION_PORT,
  PAYMENT_CONFIG,
  PAYMENT_REPOSITORY_PORT,
  TRANSACTION_PORT,
  WALLET_PORT,
} from './ports.js';
import type {
  AuditPort,
  BillerCatalogPort,
  BillerGatewayPort,
  ClockPort,
  FeePort,
  FraudCheckPort,
  IdempotencyPort,
  NotificationPort,
  PaymentProcessingConfig,
  PaymentRepositoryPort,
  TransactionPort,
  WalletPort,
} from './ports.js';

@Injectable()
export class SystemClockPort implements ClockPort {
  now(): Date {
    return new Date();
  }
}

export type PortProviderOverride<T> =
  | Type<T>
  | { readonly useClass: Type<T> }
  | { readonly useValue: T }
  | {
      readonly useFactory: (...args: unknown[]) => T | Promise<T>;
      readonly inject?: FactoryProvider<T>['inject'];
    }
  | { readonly useExisting: InjectionToken };

export interface PaymentModuleOptions {
  readonly imports?: ModuleMetadata['imports'];
  /**
   * When false the module exposes no HTTP controller; the application then
   * uses the authenticated PaymentsApiController instead. Defaults to true so
   * the module stays testable on its own with in-memory ports.
   */
  readonly exposeController?: boolean;
  readonly config?: Partial<PaymentProcessingConfig>;
  readonly walletPort?: PortProviderOverride<WalletPort>;
  readonly billerGatewayPort?: PortProviderOverride<BillerGatewayPort>;
  readonly billerCatalogPort?: PortProviderOverride<BillerCatalogPort>;
  readonly idempotencyPort?: PortProviderOverride<IdempotencyPort>;
  readonly auditPort?: PortProviderOverride<AuditPort>;
  readonly fraudCheckPort?: PortProviderOverride<FraudCheckPort>;
  readonly feePort?: PortProviderOverride<FeePort>;
  readonly paymentRepositoryPort?: PortProviderOverride<PaymentRepositoryPort>;
  readonly transactionPort?: PortProviderOverride<TransactionPort>;
  readonly notificationPort?: PortProviderOverride<NotificationPort>;
  readonly clockPort?: PortProviderOverride<ClockPort>;
}

const PORT_TOKENS = [
  WALLET_PORT,
  BILLER_GATEWAY_PORT,
  BILLER_CATALOG_PORT,
  IDEMPOTENCY_PORT,
  AUDIT_PORT,
  FRAUD_CHECK_PORT,
  FEE_PORT,
  PAYMENT_REPOSITORY_PORT,
  TRANSACTION_PORT,
  NOTIFICATION_PORT,
  CLOCK_PORT,
  PAYMENT_CONFIG,
] as const;

function buildProvider<T>(
  token: symbol,
  override: PortProviderOverride<T> | undefined,
  defaultClass: Type<T>,
): Provider {
  if (!override) {
    return { provide: token, useClass: defaultClass };
  }
  if (typeof override === 'function') {
    return { provide: token, useClass: override };
  }
  if ('useClass' in override) {
    return { provide: token, useClass: override.useClass };
  }
  if ('useValue' in override) {
    return { provide: token, useValue: override.useValue };
  }
  if ('useExisting' in override) {
    return { provide: token, useExisting: override.useExisting };
  }
  return {
    provide: token,
    useFactory: override.useFactory,
    inject: override.inject,
  };
}

function createDefaultProviders(
  options: PaymentModuleOptions = {},
  defaultClockClass: Type<ClockPort> = SystemClockPort,
): Provider[] {
  return [
    PaymentStateMachine,
    PaymentOrchestrator,
    PaymentRecoveryService,
    buildProvider<WalletPort>(
      WALLET_PORT,
      options.walletPort,
      InMemoryWalletPort,
    ),
    buildProvider<BillerGatewayPort>(
      BILLER_GATEWAY_PORT,
      options.billerGatewayPort,
      InMemoryBillerGatewayPort,
    ),
    buildProvider<BillerCatalogPort>(
      BILLER_CATALOG_PORT,
      options.billerCatalogPort,
      InMemoryBillerCatalogPort,
    ),
    buildProvider<IdempotencyPort>(
      IDEMPOTENCY_PORT,
      options.idempotencyPort,
      InMemoryIdempotencyPort,
    ),
    buildProvider<AuditPort>(AUDIT_PORT, options.auditPort, InMemoryAuditPort),
    buildProvider<FraudCheckPort>(
      FRAUD_CHECK_PORT,
      options.fraudCheckPort,
      InMemoryFraudCheckPort,
    ),
    buildProvider<FeePort>(FEE_PORT, options.feePort, InMemoryFeePort),
    buildProvider<PaymentRepositoryPort>(
      PAYMENT_REPOSITORY_PORT,
      options.paymentRepositoryPort,
      InMemoryPaymentRepositoryPort,
    ),
    buildProvider<TransactionPort>(
      TRANSACTION_PORT,
      options.transactionPort,
      InMemoryTransactionPort,
    ),
    buildProvider<NotificationPort>(
      NOTIFICATION_PORT,
      options.notificationPort,
      InMemoryNotificationPort,
    ),
    buildProvider<ClockPort>(CLOCK_PORT, options.clockPort, defaultClockClass),
    {
      provide: PAYMENT_CONFIG,
      useValue: {
        ...DEFAULT_PAYMENT_PROCESSING_CONFIG,
        ...options.config,
      },
    },
  ];
}

@Module({
  controllers: [PaymentController],
  providers: createDefaultProviders({}, SystemClockPort),
  exports: [
    PaymentStateMachine,
    PaymentOrchestrator,
    PaymentRecoveryService,
    ...PORT_TOKENS,
  ],
})
export class PaymentModule {
  static register(options: PaymentModuleOptions = {}): DynamicModule {
    return {
      module: PaymentModule,
      imports: options.imports ?? [],
      controllers:
        options.exposeController === false ? [] : [PaymentController],
      providers: createDefaultProviders(options, SystemClockPort),
      exports: [
        PaymentStateMachine,
        PaymentOrchestrator,
        PaymentRecoveryService,
        ...PORT_TOKENS,
      ],
    };
  }

  static forTesting(options: PaymentModuleOptions = {}): DynamicModule {
    return {
      module: PaymentModule,
      imports: options.imports ?? [],
      controllers: [PaymentController],
      providers: createDefaultProviders(options, FakeClockPort),
      exports: [
        PaymentStateMachine,
        PaymentOrchestrator,
        PaymentRecoveryService,
        ...PORT_TOKENS,
      ],
    };
  }
}
