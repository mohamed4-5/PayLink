import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PaymentStatus } from '../payment-state-machine.js';
import { CLOCK_PORT } from '../ports.js';
import type {
  AgentCommissionRequest,
  AuditEntryInput,
  AuditPort,
  BillerCatalogPort,
  BillerGatewayPort,
  BillerInquiryRequest,
  BillerInquiryResponse,
  BillerPayRequest,
  BillerQueryRequest,
  BillerResponse,
  BillerServiceCatalogEntry,
  ClockPort,
  FeePort,
  FeeQuote,
  FeeQuoteRequest,
  FraudCheckContext,
  FraudCheckPort,
  FraudVerdict,
  HoldFundsResult,
  IdempotencyPort,
  IdempotencyReservationResult,
  NotificationPort,
  PaymentNotificationEvent,
  PaymentRecord,
  PaymentRepositoryPort,
  PaymentStateChangeRecord,
  ScheduleUnknownRetryInput,
  TransactionContext,
  TransactionOptions,
  TransactionPort,
  UpdatePaymentTransitionInput,
  WalletBalanceSnapshot,
  WalletCaptureRequest,
  WalletHoldRequest,
  WalletPort,
  WalletReleaseRequest,
} from '../ports.js';

export interface InMemoryTransactionContext extends TransactionContext {
  readonly registerRollback?: (undo: () => void) => void;
}

function registerRollback(
  tx: TransactionContext | undefined,
  undo: () => void,
): void {
  const inMemoryTx = tx as InMemoryTransactionContext | undefined;
  inMemoryTx?.registerRollback?.(undo);
}

const DEFAULT_CLOCK: ClockPort = {
  now: () => new Date(),
};

@Injectable()
export class FakeClockPort implements ClockPort {
  private currentTime = new Date('2026-01-01T12:00:00.000Z');

  static at(initialTime: Date): FakeClockPort {
    const clock = new FakeClockPort();
    clock.setNow(initialTime);
    return clock;
  }

  now(): Date {
    return new Date(this.currentTime.getTime());
  }

  setNow(date: Date): void {
    this.currentTime = new Date(date.getTime());
  }

  advanceBy(ms: number): void {
    this.currentTime = new Date(this.currentTime.getTime() + ms);
  }
}

class KeyedMutexManager {
  private readonly queues = new Map<string, Promise<void>>();

  async acquire(key: string): Promise<() => void> {
    const previous = this.queues.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = (previous ?? Promise.resolve()).then(() => current);
    this.queues.set(key, tail);

    if (previous) {
      await previous;
    }

    return () => {
      release();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    };
  }
}

@Injectable()
export class InMemoryTransactionPort implements TransactionPort {
  private readonly mutexes = new KeyedMutexManager();
  private lockAcquisitions = 0;
  private rollbackCount = 0;

  async runInTransaction<T>(
    options: TransactionOptions,
    work: (tx: TransactionContext) => Promise<T>,
  ): Promise<T> {
    // Acquire account lock before reference lock globally to prevent AB-BA deadlocks.
    const lockKeys: string[] = [];
    if (options.accountLockId) {
      lockKeys.push(`account:${options.accountLockId}`);
    }
    if (options.referenceLockId) {
      lockKeys.push(`reference:${options.referenceLockId}`);
    }

    const releases: Array<() => void> = [];
    const undoStack: Array<() => void> = [];
    const txContext: InMemoryTransactionContext = {
      txId: randomUUID(),
      registerRollback: (undo) => {
        undoStack.push(undo);
      },
    };

    try {
      for (const key of lockKeys) {
        releases.push(await this.mutexes.acquire(key));
        this.lockAcquisitions += 1;
      }
      return await work(txContext);
    } catch (error) {
      this.rollbackCount += 1;
      for (let i = undoStack.length - 1; i >= 0; i -= 1) {
        undoStack[i]();
      }
      throw error;
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        releases[i]();
      }
    }
  }

  getLockAcquisitionCount(): number {
    return this.lockAcquisitions;
  }

  getRollbackCount(): number {
    return this.rollbackCount;
  }
}

export interface InMemoryLedgerEntry {
  readonly id: string;
  readonly groupId: string;
  readonly walletKey: string;
  readonly paymentId: string | null;
  readonly entryType:
    | 'TOP_UP'
    | 'HOLD'
    | 'RELEASE'
    | 'CHARGE'
    | 'FEE'
    | 'COMMISSION';
  readonly bucket: 'AVAILABLE' | 'HELD';
  readonly amountPiasters: bigint;
  readonly createdAt: Date;
}

@Injectable()
export class InMemoryWalletPort implements WalletPort {
  private readonly userWallets = new Map<
    string,
    { availablePiasters: bigint; heldPiasters: bigint }
  >();
  private readonly billerPayable = new Map<string, bigint>();
  private platformRevenuePiasters = 0n;
  private readonly ledgerEntries: InMemoryLedgerEntry[] = [];
  private readonly heldPayments = new Map<string, string>();
  private readonly capturedPayments = new Map<string, string>();
  private readonly releasedPayments = new Map<string, string>();
  private readonly creditedCommissions = new Map<string, string>();
  private readonly clock: ClockPort;
  private holdCheckDelayMs = 0;

  constructor(@Optional() @Inject(CLOCK_PORT) clock?: ClockPort) {
    this.clock = clock ?? DEFAULT_CLOCK;
  }

  setHoldCheckDelayMs(ms: number): void {
    this.holdCheckDelayMs = ms;
  }

  seedWallet(accountId: string, topUpPiasters: bigint): void {
    if (typeof topUpPiasters !== 'bigint' || topUpPiasters < 0n) {
      throw new Error('Wallet balance must be a non-negative bigint');
    }
    const existing = this.userWallets.get(accountId);
    if (!existing) {
      this.userWallets.set(accountId, {
        availablePiasters: topUpPiasters,
        heldPiasters: 0n,
      });
    } else {
      existing.availablePiasters += topUpPiasters;
    }

    if (topUpPiasters === 0n) {
      return;
    }

    const groupId = randomUUID();
    this.appendBalancedGroup(groupId, [
      {
        walletKey: 'EXTERNAL_FUNDING',
        paymentId: null,
        entryType: 'TOP_UP',
        bucket: 'AVAILABLE',
        amountPiasters: -topUpPiasters,
      },
      {
        walletKey: `USER:${accountId}`,
        paymentId: null,
        entryType: 'TOP_UP',
        bucket: 'AVAILABLE',
        amountPiasters: topUpPiasters,
      },
    ]);
  }

  async getBalance(accountId: string): Promise<WalletBalanceSnapshot> {
    const wallet = this.userWallets.get(accountId);
    if (!wallet) {
      return {
        accountId,
        availablePiasters: 0n,
        heldPiasters: 0n,
      };
    }
    return {
      accountId,
      availablePiasters: wallet.availablePiasters,
      heldPiasters: wallet.heldPiasters,
    };
  }

  async holdFunds(
    request: WalletHoldRequest,
    tx?: TransactionContext,
  ): Promise<HoldFundsResult> {
    const wallet = this.userWallets.get(request.accountId);
    if (!wallet) {
      return {
        ok: false,
        reason: 'WALLET_NOT_FOUND',
        availablePiasters: 0n,
      };
    }

    const existingHoldGroupId = this.heldPayments.get(request.paymentId);
    if (existingHoldGroupId) {
      return {
        ok: true,
        ledgerGroupId: existingHoldGroupId,
        snapshot: {
          accountId: request.accountId,
          availablePiasters: wallet.availablePiasters,
          heldPiasters: wallet.heldPiasters,
        },
      };
    }

    const availableBefore = wallet.availablePiasters;
    // Intentional async yield without a private mutex so tests prove TransactionPort locking.
    if (this.holdCheckDelayMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, this.holdCheckDelayMs),
      );
    }

    if (availableBefore < request.totalPiasters) {
      return {
        ok: false,
        reason: 'INSUFFICIENT_FUNDS',
        availablePiasters: availableBefore,
      };
    }

    const prevAvailable = wallet.availablePiasters;
    const prevHeld = wallet.heldPiasters;
    wallet.availablePiasters -= request.totalPiasters;
    wallet.heldPiasters += request.totalPiasters;

    const groupId = randomUUID();
    this.heldPayments.set(request.paymentId, groupId);
    const ledgerStartIdx = this.ledgerEntries.length;

    this.appendBalancedGroup(groupId, [
      {
        walletKey: `USER:${request.accountId}`,
        paymentId: request.paymentId,
        entryType: 'HOLD',
        bucket: 'AVAILABLE',
        amountPiasters: -request.totalPiasters,
      },
      {
        walletKey: `USER:${request.accountId}`,
        paymentId: request.paymentId,
        entryType: 'HOLD',
        bucket: 'HELD',
        amountPiasters: request.totalPiasters,
      },
    ]);

    registerRollback(tx, () => {
      wallet.availablePiasters = prevAvailable;
      wallet.heldPiasters = prevHeld;
      this.heldPayments.delete(request.paymentId);
      this.ledgerEntries.splice(ledgerStartIdx, 2);
    });

    return {
      ok: true,
      ledgerGroupId: groupId,
      snapshot: {
        accountId: request.accountId,
        availablePiasters: wallet.availablePiasters,
        heldPiasters: wallet.heldPiasters,
      },
    };
  }

  async captureHeldFunds(
    request: WalletCaptureRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }> {
    const existingGroupId = this.capturedPayments.get(request.paymentId);
    if (existingGroupId) {
      return { ledgerGroupId: existingGroupId };
    }
    if (this.releasedPayments.has(request.paymentId)) {
      throw new Error(
        `Cannot capture already-released payment ${request.paymentId}`,
      );
    }

    const wallet = this.userWallets.get(request.customerAccountId);
    const total = request.amountPiasters + request.feePiasters;
    if (!wallet || wallet.heldPiasters < total) {
      throw new Error(
        `Insufficient held funds for payment ${request.paymentId}`,
      );
    }

    const prevHeld = wallet.heldPiasters;
    const prevBiller = this.billerPayable.get(request.billerCode);
    const prevRevenue = this.platformRevenuePiasters;

    wallet.heldPiasters -= total;
    this.billerPayable.set(
      request.billerCode,
      (prevBiller ?? 0n) + request.amountPiasters,
    );
    this.platformRevenuePiasters += request.feePiasters;

    const groupId = randomUUID();
    this.capturedPayments.set(request.paymentId, groupId);

    const entries: Array<
      Omit<InMemoryLedgerEntry, 'id' | 'groupId' | 'createdAt'>
    > = [
      {
        walletKey: `USER:${request.customerAccountId}`,
        paymentId: request.paymentId,
        entryType: 'CHARGE',
        bucket: 'HELD',
        amountPiasters: -total,
      },
      {
        walletKey: `BILLER_PAYABLE:${request.billerCode}`,
        paymentId: request.paymentId,
        entryType: 'CHARGE',
        bucket: 'AVAILABLE',
        amountPiasters: request.amountPiasters,
      },
    ];
    if (request.feePiasters > 0n) {
      entries.push({
        walletKey: 'PLATFORM_REVENUE',
        paymentId: request.paymentId,
        entryType: 'FEE',
        bucket: 'AVAILABLE',
        amountPiasters: request.feePiasters,
      });
    }

    const ledgerStartIdx = this.ledgerEntries.length;
    this.appendBalancedGroup(groupId, entries);

    registerRollback(tx, () => {
      wallet.heldPiasters = prevHeld;
      if (prevBiller === undefined) {
        this.billerPayable.delete(request.billerCode);
      } else {
        this.billerPayable.set(request.billerCode, prevBiller);
      }
      this.platformRevenuePiasters = prevRevenue;
      this.capturedPayments.delete(request.paymentId);
      this.ledgerEntries.splice(ledgerStartIdx, entries.length);
    });

    return { ledgerGroupId: groupId };
  }

  async releaseHeldFunds(
    request: WalletReleaseRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }> {
    const existingGroupId = this.releasedPayments.get(request.paymentId);
    if (existingGroupId) {
      return { ledgerGroupId: existingGroupId };
    }
    if (this.capturedPayments.has(request.paymentId)) {
      throw new Error(
        `Cannot release already-captured payment ${request.paymentId}`,
      );
    }

    const wallet = this.userWallets.get(request.customerAccountId);
    if (!wallet || wallet.heldPiasters < request.totalPiasters) {
      throw new Error(
        `Insufficient held funds to release for payment ${request.paymentId}`,
      );
    }

    const prevHeld = wallet.heldPiasters;
    const prevAvailable = wallet.availablePiasters;
    wallet.heldPiasters -= request.totalPiasters;
    wallet.availablePiasters += request.totalPiasters;

    const groupId = randomUUID();
    this.releasedPayments.set(request.paymentId, groupId);
    const ledgerStartIdx = this.ledgerEntries.length;

    this.appendBalancedGroup(groupId, [
      {
        walletKey: `USER:${request.customerAccountId}`,
        paymentId: request.paymentId,
        entryType: 'RELEASE',
        bucket: 'HELD',
        amountPiasters: -request.totalPiasters,
      },
      {
        walletKey: `USER:${request.customerAccountId}`,
        paymentId: request.paymentId,
        entryType: 'RELEASE',
        bucket: 'AVAILABLE',
        amountPiasters: request.totalPiasters,
      },
    ]);

    registerRollback(tx, () => {
      wallet.heldPiasters = prevHeld;
      wallet.availablePiasters = prevAvailable;
      this.releasedPayments.delete(request.paymentId);
      this.ledgerEntries.splice(ledgerStartIdx, 2);
    });

    return { ledgerGroupId: groupId };
  }

  async creditAgentCommission(
    request: AgentCommissionRequest,
    tx?: TransactionContext,
  ): Promise<{ readonly ledgerGroupId: string }> {
    const existingGroupId = this.creditedCommissions.get(request.paymentId);
    if (existingGroupId) {
      return { ledgerGroupId: existingGroupId };
    }

    const existedBefore = this.userWallets.has(request.agentAccountId);
    let agentWallet = this.userWallets.get(request.agentAccountId);
    if (!agentWallet) {
      agentWallet = { availablePiasters: 0n, heldPiasters: 0n };
      this.userWallets.set(request.agentAccountId, agentWallet);
    }

    const prevRevenue = this.platformRevenuePiasters;
    const prevAvailable = agentWallet.availablePiasters;
    this.platformRevenuePiasters -= request.commissionPiasters;
    agentWallet.availablePiasters += request.commissionPiasters;

    const groupId = randomUUID();
    this.creditedCommissions.set(request.paymentId, groupId);
    const ledgerStartIdx = this.ledgerEntries.length;

    this.appendBalancedGroup(groupId, [
      {
        walletKey: 'PLATFORM_REVENUE',
        paymentId: request.paymentId,
        entryType: 'COMMISSION',
        bucket: 'AVAILABLE',
        amountPiasters: -request.commissionPiasters,
      },
      {
        walletKey: `USER:${request.agentAccountId}`,
        paymentId: request.paymentId,
        entryType: 'COMMISSION',
        bucket: 'AVAILABLE',
        amountPiasters: request.commissionPiasters,
      },
    ]);

    registerRollback(tx, () => {
      this.platformRevenuePiasters = prevRevenue;
      if (!existedBefore) {
        this.userWallets.delete(request.agentAccountId);
      } else {
        agentWallet.availablePiasters = prevAvailable;
      }
      this.creditedCommissions.delete(request.paymentId);
      this.ledgerEntries.splice(ledgerStartIdx, 2);
    });

    return { ledgerGroupId: groupId };
  }

  getSnapshot(accountId: string): WalletBalanceSnapshot {
    const wallet = this.userWallets.get(accountId);
    return {
      accountId,
      availablePiasters: wallet?.availablePiasters ?? 0n,
      heldPiasters: wallet?.heldPiasters ?? 0n,
    };
  }

  getBillerPayable(billerCode: string): bigint {
    return this.billerPayable.get(billerCode) ?? 0n;
  }

  getPlatformRevenue(): bigint {
    return this.platformRevenuePiasters;
  }

  getLedgerEntries(): readonly InMemoryLedgerEntry[] {
    return [...this.ledgerEntries];
  }

  getWalletLedgerSum(accountId: string): bigint {
    const key = `USER:${accountId}`;
    return this.ledgerEntries
      .filter((entry) => entry.walletKey === key)
      .reduce((sum, entry) => sum + entry.amountPiasters, 0n);
  }

  private appendBalancedGroup(
    groupId: string,
    items: ReadonlyArray<
      Omit<InMemoryLedgerEntry, 'id' | 'groupId' | 'createdAt'>
    >,
  ): void {
    const total = items.reduce(
      (sum, item) => sum + item.amountPiasters,
      0n,
    );
    if (total !== 0n) {
      throw new Error(
        `Ledger group ${groupId} does not balance to 0n (got ${total.toString()}n)`,
      );
    }
    const now = this.clock.now();
    for (const item of items) {
      this.ledgerEntries.push({
        id: randomUUID(),
        groupId,
        createdAt: now,
        ...item,
      });
    }
  }
}

@Injectable()
export class InMemoryBillerCatalogPort implements BillerCatalogPort {
  private readonly services = new Map<string, BillerServiceCatalogEntry>([
    [
      'ELECTRO_CO::ELEC_BILL',
      {
        billerCode: 'ELECTRO_CO',
        serviceCode: 'ELEC_BILL',
        isActive: true,
        requireExactAmount: false,
      },
    ],
    [
      'AQUA_CO::WATER_BILL',
      {
        billerCode: 'AQUA_CO',
        serviceCode: 'WATER_BILL',
        isActive: true,
        requireExactAmount: true,
      },
    ],
    [
      'TOPUP_NET::MOBILE_TOPUP',
      {
        billerCode: 'TOPUP_NET',
        serviceCode: 'MOBILE_TOPUP',
        isActive: true,
        requireExactAmount: false,
      },
    ],
    [
      'NET_CO::INTERNET_BILL',
      {
        billerCode: 'NET_CO',
        serviceCode: 'INTERNET_BILL',
        isActive: true,
        requireExactAmount: false,
      },
    ],
  ]);

  setService(entry: BillerServiceCatalogEntry): void {
    this.services.set(this.toKey(entry.billerCode, entry.serviceCode), entry);
  }

  setServiceActive(
    billerCode: string,
    serviceCode: string,
    isActive: boolean,
  ): void {
    const key = this.toKey(billerCode, serviceCode);
    const existing = this.services.get(key);
    if (!existing) {
      throw new Error(`Service not found in catalog: ${key}`);
    }
    this.services.set(key, { ...existing, isActive });
  }

  async findService(
    billerCode: string,
    serviceCode: string,
  ): Promise<BillerServiceCatalogEntry | null> {
    return this.services.get(this.toKey(billerCode, serviceCode)) ?? null;
  }

  private toKey(billerCode: string, serviceCode: string): string {
    return `${billerCode}::${serviceCode}`;
  }
}

export interface FakeBillerBehavior {
  readonly latencyMs?: number;
  readonly status?: BillerResponse['status'];
  readonly billerReference?: string;
  readonly errorCode?: string;
  readonly message?: string;
  readonly inquireAmountPiasters?: bigint;
  readonly throwError?: Error;
}

@Injectable()
export class InMemoryBillerGatewayPort implements BillerGatewayPort {
  private readonly billerBehaviors = new Map<string, FakeBillerBehavior>();
  private readonly referencePayQueue = new Map<string, FakeBillerBehavior[]>();
  private readonly referenceQueryQueue = new Map<
    string,
    FakeBillerBehavior[]
  >();
  private defaultBehavior: FakeBillerBehavior = {
    latencyMs: 0,
    status: 'PAID',
  };
  private readonly payCalls: Array<{
    reference: string;
    billerCode: string;
    amountPiasters: bigint;
  }> = [];
  private readonly queryCalls: Array<{
    reference: string;
    billerCode: string;
  }> = [];

  setDefaultBehavior(behavior: FakeBillerBehavior): void {
    this.defaultBehavior = behavior;
  }

  setBillerBehavior(billerCode: string, behavior: FakeBillerBehavior): void {
    this.billerBehaviors.set(billerCode, behavior);
  }

  enqueuePayBehaviorForReference(
    reference: string,
    behavior: FakeBillerBehavior,
  ): void {
    const list = this.referencePayQueue.get(reference) ?? [];
    list.push(behavior);
    this.referencePayQueue.set(reference, list);
  }

  enqueueQueryBehaviorForReference(
    reference: string,
    behavior: FakeBillerBehavior,
  ): void {
    const list = this.referenceQueryQueue.get(reference) ?? [];
    list.push(behavior);
    this.referenceQueryQueue.set(reference, list);
  }

  async inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    const behavior =
      this.billerBehaviors.get(request.billerCode) ?? this.defaultBehavior;
    await this.delayWithAbort(behavior.latencyMs ?? 0, request.signal);
    if (behavior.throwError) {
      throw behavior.throwError;
    }
    if (behavior.inquireAmountPiasters === undefined) {
      throw new Error(
        `InMemoryBillerGatewayPort: inquireAmountPiasters must be configured for biller ${request.billerCode}`,
      );
    }
    return {
      amountPiasters: behavior.inquireAmountPiasters,
    };
  }

  async pay(request: BillerPayRequest): Promise<BillerResponse> {
    this.payCalls.push({
      reference: request.reference,
      billerCode: request.billerCode,
      amountPiasters: request.amountPiasters,
    });

    const queued = this.referencePayQueue.get(request.reference)?.shift();
    const behavior =
      queued ??
      this.billerBehaviors.get(request.billerCode) ??
      this.defaultBehavior;

    await this.delayWithAbort(behavior.latencyMs ?? 0, request.signal);
    if (behavior.throwError) {
      throw behavior.throwError;
    }
    return {
      status: behavior.status ?? 'PAID',
      billerReference:
        behavior.billerReference ?? `BLR-${request.reference.slice(0, 12)}`,
      errorCode: behavior.errorCode,
      message: behavior.message,
    };
  }

  async queryStatus(request: BillerQueryRequest): Promise<BillerResponse> {
    this.queryCalls.push({
      reference: request.reference,
      billerCode: request.billerCode,
    });

    const queued = this.referenceQueryQueue.get(request.reference)?.shift();
    const behavior =
      queued ??
      this.billerBehaviors.get(request.billerCode) ??
      this.defaultBehavior;

    await this.delayWithAbort(behavior.latencyMs ?? 0, request.signal);
    if (behavior.throwError) {
      throw behavior.throwError;
    }
    return {
      status: behavior.status ?? 'PAID',
      billerReference:
        behavior.billerReference ?? `BLR-${request.reference.slice(0, 12)}`,
      errorCode: behavior.errorCode,
      message: behavior.message,
    };
  }

  getPayCalls(): ReadonlyArray<{
    reference: string;
    billerCode: string;
    amountPiasters: bigint;
  }> {
    return [...this.payCalls];
  }

  getQueryCalls(): ReadonlyArray<{ reference: string; billerCode: string }> {
    return [...this.queryCalls];
  }

  private async delayWithAbort(
    ms: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (ms <= 0) {
      return;
    }
    if (signal?.aborted) {
      throw new Error('Biller request aborted');
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Biller request aborted'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

interface StoredIdempotencyRecord {
  readonly accountId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  paymentId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

@Injectable()
export class InMemoryIdempotencyPort implements IdempotencyPort {
  private readonly records = new Map<string, StoredIdempotencyRecord>();

  async seedInProgress(params: {
    readonly accountId: string;
    readonly idempotencyKey: string;
    readonly requestHash: string;
    readonly now: Date;
    readonly ttlMs: number;
  }): Promise<void> {
    this.records.set(this.toKey(params.accountId, params.idempotencyKey), {
      accountId: params.accountId,
      idempotencyKey: params.idempotencyKey,
      requestHash: params.requestHash,
      paymentId: null,
      createdAt: params.now,
      expiresAt: new Date(params.now.getTime() + params.ttlMs),
    });
  }

  async lookup(params: {
    readonly accountId: string;
    readonly idempotencyKey: string;
    readonly requestHash: string;
    readonly now: Date;
  }): Promise<
    | { readonly status: 'REPLAY'; readonly paymentId: string }
    | { readonly status: 'IN_PROGRESS' }
    | { readonly status: 'CONFLICT'; readonly existingHash: string }
    | null
  > {
    const key = this.toKey(params.accountId, params.idempotencyKey);
    const existing = this.records.get(key);
    if (!existing || existing.expiresAt.getTime() <= params.now.getTime()) {
      return null;
    }
    if (existing.requestHash !== params.requestHash) {
      return { status: 'CONFLICT', existingHash: existing.requestHash };
    }
    if (existing.paymentId === null) {
      return { status: 'IN_PROGRESS' };
    }
    return { status: 'REPLAY', paymentId: existing.paymentId };
  }

  async reserve(
    params: {
      readonly accountId: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly now: Date;
      readonly ttlMs: number;
    },
    tx?: TransactionContext,
  ): Promise<IdempotencyReservationResult> {
    const key = this.toKey(params.accountId, params.idempotencyKey);
    const existing = this.records.get(key);

    if (existing) {
      if (existing.expiresAt.getTime() <= params.now.getTime()) {
        this.records.delete(key);
      } else if (existing.requestHash !== params.requestHash) {
        return { status: 'CONFLICT', existingHash: existing.requestHash };
      } else if (existing.paymentId === null) {
        return { status: 'IN_PROGRESS' };
      } else {
        return { status: 'REPLAY', paymentId: existing.paymentId };
      }
    }

    const prevRecord = existing ? { ...existing } : undefined;
    this.records.set(key, {
      accountId: params.accountId,
      idempotencyKey: params.idempotencyKey,
      requestHash: params.requestHash,
      paymentId: null,
      createdAt: params.now,
      expiresAt: new Date(params.now.getTime() + params.ttlMs),
    });

    registerRollback(tx, () => {
      if (prevRecord) {
        this.records.set(key, prevRecord);
      } else {
        this.records.delete(key);
      }
    });

    return { status: 'RESERVED' };
  }

  async attachPayment(
    params: {
      readonly accountId: string;
      readonly idempotencyKey: string;
      readonly paymentId: string;
    },
    tx?: TransactionContext,
  ): Promise<void> {
    const record = this.records.get(
      this.toKey(params.accountId, params.idempotencyKey),
    );
    if (!record) {
      throw new Error('Cannot attach payment to missing idempotency record');
    }
    const prevPaymentId = record.paymentId;
    record.paymentId = params.paymentId;
    registerRollback(tx, () => {
      record.paymentId = prevPaymentId;
    });
  }

  async releaseReservation(params: {
    readonly accountId: string;
    readonly idempotencyKey: string;
  }): Promise<void> {
    const key = this.toKey(params.accountId, params.idempotencyKey);
    const record = this.records.get(key);
    if (record && record.paymentId === null) {
      this.records.delete(key);
    }
  }

  getRecordCount(): number {
    return this.records.size;
  }

  private toKey(accountId: string, idempotencyKey: string): string {
    return `${accountId}::${idempotencyKey}`;
  }
}

@Injectable()
export class InMemoryAuditPort implements AuditPort {
  private readonly entries: AuditEntryInput[] = [];
  private readonly clock: ClockPort;

  constructor(@Optional() @Inject(CLOCK_PORT) clock?: ClockPort) {
    this.clock = clock ?? DEFAULT_CLOCK;
  }

  async record(entry: AuditEntryInput, tx?: TransactionContext): Promise<void> {
    const stored: AuditEntryInput = {
      ...entry,
      createdAt: entry.createdAt ?? this.clock.now(),
    };
    this.entries.push(stored);
    registerRollback(tx, () => {
      const idx = this.entries.lastIndexOf(stored);
      if (idx !== -1) {
        this.entries.splice(idx, 1);
      }
    });
  }

  getEntries(): readonly AuditEntryInput[] {
    return [...this.entries];
  }

  findByAction(action: string): readonly AuditEntryInput[] {
    return this.entries.filter((entry) => entry.action === action);
  }
}

@Injectable()
export class InMemoryFraudCheckPort implements FraudCheckPort {
  private minAmountPiasters = 500n;
  private maxAmountPiasters = 1_000_000n;
  private dailyLimitPiasters: bigint | null = null;
  private readonly dailySpend = new Map<string, bigint>();
  private readonly blockedAccounts = new Set<string>();
  private nextOverride: FraudVerdict | null = null;

  configureAmountBounds(minPiasters: bigint, maxPiasters: bigint): void {
    this.minAmountPiasters = minPiasters;
    this.maxAmountPiasters = maxPiasters;
  }

  configureDailyLimit(limitPiasters: bigint | null): void {
    this.dailyLimitPiasters = limitPiasters;
  }

  blockAccount(accountId: string): void {
    this.blockedAccounts.add(accountId);
  }

  setNextVerdict(verdict: FraudVerdict): void {
    this.nextOverride = verdict;
  }

  async evaluate(
    context: FraudCheckContext,
    tx?: TransactionContext,
  ): Promise<FraudVerdict> {
    if (this.nextOverride) {
      const verdict = this.nextOverride;
      this.nextOverride = null;
      return verdict;
    }

    if (this.blockedAccounts.has(context.customerAccountId)) {
      return {
        passed: false,
        ruleName: 'AccountBlockedRule',
        reason: 'Customer account is blocked',
      };
    }

    if (
      context.amountPiasters < this.minAmountPiasters ||
      context.amountPiasters > this.maxAmountPiasters
    ) {
      return {
        passed: false,
        ruleName: 'AmountRangeRule',
        reason: `Amount ${context.amountPiasters.toString()} outside allowed range`,
      };
    }

    if (this.dailyLimitPiasters !== null) {
      const spentSoFar = this.dailySpend.get(context.customerAccountId) ?? 0n;
      if (spentSoFar + context.amountPiasters > this.dailyLimitPiasters) {
        return {
          passed: false,
          ruleName: 'DailyLimitRule',
          reason: 'Daily spending limit exceeded',
        };
      }
      this.dailySpend.set(
        context.customerAccountId,
        spentSoFar + context.amountPiasters,
      );
      registerRollback(tx, () => {
        if (spentSoFar === 0n) {
          this.dailySpend.delete(context.customerAccountId);
        } else {
          this.dailySpend.set(context.customerAccountId, spentSoFar);
        }
      });
    }

    return { passed: true };
  }
}

@Injectable()
export class InMemoryFeePort implements FeePort {
  private feeBps = 200n; // 2.00%
  private fixedFeeOverridePiasters: bigint | null = null;

  setFeeBps(bps: bigint): void {
    this.feeBps = bps;
    this.fixedFeeOverridePiasters = null;
  }

  setFixedFeeOverride(feePiasters: bigint | null): void {
    this.fixedFeeOverridePiasters = feePiasters;
  }

  async quote(request: FeeQuoteRequest): Promise<FeeQuote> {
    const feePiasters =
      this.fixedFeeOverridePiasters !== null
        ? this.fixedFeeOverridePiasters
        : (request.amountPiasters * this.feeBps + 5_000n) / 10_000n;

    // Agent commission is 40% of actual fee (half-up integer rounding in piasters).
    const commissionPiasters =
      request.hasAgent && feePiasters > 0n
        ? (feePiasters * 40n + 50n) / 100n
        : 0n;

    return {
      amountPiasters: request.amountPiasters,
      feePiasters,
      commissionPiasters,
      totalPiasters: request.amountPiasters + feePiasters,
    };
  }
}

function clonePayment(payment: PaymentRecord): PaymentRecord {
  return {
    ...payment,
    billFields: structuredClone(payment.billFields),
    createdAt: new Date(payment.createdAt.getTime()),
    updatedAt: new Date(payment.updatedAt.getTime()),
    nextRetryAt: payment.nextRetryAt
      ? new Date(payment.nextRetryAt.getTime())
      : null,
  };
}

@Injectable()
export class InMemoryPaymentRepositoryPort implements PaymentRepositoryPort {
  private readonly paymentsById = new Map<string, PaymentRecord>();
  private readonly idByReference = new Map<string, string>();
  private readonly stateHistory = new Map<string, PaymentStateChangeRecord[]>();

  async create(
    payment: PaymentRecord,
    initialReason?: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord> {
    if (this.paymentsById.has(payment.id)) {
      throw new Error(`Payment already exists: ${payment.id}`);
    }
    if (this.idByReference.has(payment.reference)) {
      throw new Error(`Duplicate payment reference: ${payment.reference}`);
    }
    const stored = clonePayment(payment);
    this.paymentsById.set(stored.id, stored);
    this.idByReference.set(stored.reference, stored.id);
    this.stateHistory.set(stored.id, [
      {
        id: randomUUID(),
        paymentId: stored.id,
        fromState: null,
        toState: stored.state,
        reason: initialReason,
        changedAt: new Date(stored.createdAt.getTime()),
      },
    ]);

    registerRollback(tx, () => {
      this.paymentsById.delete(stored.id);
      this.idByReference.delete(stored.reference);
      this.stateHistory.delete(stored.id);
    });

    return clonePayment(stored);
  }

  async seedPayment(payment: PaymentRecord): Promise<PaymentRecord> {
    return this.create(payment, 'Seeded payment');
  }

  async findById(paymentId: string): Promise<PaymentRecord | null> {
    const found = this.paymentsById.get(paymentId);
    return found ? clonePayment(found) : null;
  }

  async findByReference(reference: string): Promise<PaymentRecord | null> {
    const id = this.idByReference.get(reference);
    if (!id) {
      return null;
    }
    const found = this.paymentsById.get(id);
    return found ? clonePayment(found) : null;
  }

  async updateTransition(
    input: UpdatePaymentTransitionInput,
    tx?: TransactionContext,
  ): Promise<PaymentRecord> {
    const current = this.paymentsById.get(input.paymentId);
    if (!current) {
      throw new Error(`Payment not found: ${input.paymentId}`);
    }
    if (current.state !== input.expectedFromState) {
      throw new Error(
        `Optimistic state mismatch for ${current.id}: expected ${input.expectedFromState}, actual ${current.state}`,
      );
    }

    const updated: PaymentRecord = {
      ...current,
      state: input.nextState,
      billerReference:
        input.billerReference !== undefined
          ? input.billerReference
          : current.billerReference,
      failureReason:
        input.failureReason !== undefined
          ? input.failureReason
          : current.failureReason,
      retryAttempt:
        input.retryAttempt !== undefined
          ? input.retryAttempt
          : current.retryAttempt,
      nextRetryAt:
        input.nextRetryAt !== undefined
          ? input.nextRetryAt
          : current.nextRetryAt,
      updatedAt: input.updatedAt,
    };

    this.paymentsById.set(current.id, updated);
    const history = this.stateHistory.get(current.id) ?? [];
    const prevHistoryLength = history.length;

    if (current.state !== input.nextState) {
      history.push({
        id: randomUUID(),
        paymentId: current.id,
        fromState: current.state,
        toState: input.nextState,
        reason: input.reason,
        changedAt: new Date(input.updatedAt.getTime()),
      });
      this.stateHistory.set(current.id, history);
    }

    registerRollback(tx, () => {
      this.paymentsById.set(current.id, current);
      history.length = prevHistoryLength;
    });

    return clonePayment(updated);
  }

  async scheduleNextUnknownRetry(
    input: ScheduleUnknownRetryInput,
    tx?: TransactionContext,
  ): Promise<PaymentRecord> {
    const current = this.paymentsById.get(input.paymentId);
    if (!current) {
      throw new Error(`Payment not found: ${input.paymentId}`);
    }
    if (current.state !== PaymentStatus.Unknown) {
      throw new Error(
        `Cannot schedule Unknown retry for ${current.id} in state ${current.state}`,
      );
    }

    const updated: PaymentRecord = {
      ...current,
      retryAttempt: input.retryAttempt,
      nextRetryAt: input.nextRetryAt,
      updatedAt: input.updatedAt,
    };
    this.paymentsById.set(current.id, updated);

    registerRollback(tx, () => {
      this.paymentsById.set(current.id, current);
    });

    return clonePayment(updated);
  }

  async getStateHistory(
    paymentId: string,
  ): Promise<readonly PaymentStateChangeRecord[]> {
    return (this.stateHistory.get(paymentId) ?? []).map((entry) => ({
      ...entry,
      changedAt: new Date(entry.changedAt.getTime()),
    }));
  }

  async findStuckPayments(
    state:
      | PaymentStatus.Initiated
      | PaymentStatus.FundsHeld
      | PaymentStatus.SentToBiller,
    updatedBefore: Date,
    limit?: number,
  ): Promise<readonly PaymentRecord[]> {
    const cutoffMs = updatedBefore.getTime();
    const matches = [...this.paymentsById.values()]
      .filter(
        (payment) =>
          payment.state === state && payment.updatedAt.getTime() <= cutoffMs,
      )
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
      .map(clonePayment);

    return limit !== undefined ? matches.slice(0, limit) : matches;
  }

  async findDueUnknownRetries(
    asOf: Date,
    limit?: number,
  ): Promise<readonly PaymentRecord[]> {
    const asOfMs = asOf.getTime();
    const matches = [...this.paymentsById.values()]
      .filter(
        (payment) =>
          payment.state === PaymentStatus.Unknown &&
          payment.nextRetryAt !== null &&
          payment.nextRetryAt.getTime() <= asOfMs,
      )
      .sort(
        (a, b) =>
          (a.nextRetryAt?.getTime() ?? 0) - (b.nextRetryAt?.getTime() ?? 0),
      )
      .map(clonePayment);

    return limit !== undefined ? matches.slice(0, limit) : matches;
  }
}

@Injectable()
export class InMemoryNotificationPort implements NotificationPort {
  private readonly events: PaymentNotificationEvent[] = [];
  private shouldFail = false;

  setShouldFail(fail: boolean): void {
    this.shouldFail = fail;
  }

  async notify(event: PaymentNotificationEvent): Promise<void> {
    if (this.shouldFail) {
      throw new Error('Simulated notification gateway failure');
    }
    this.events.push(event);
  }

  getEvents(): readonly PaymentNotificationEvent[] {
    return [...this.events];
  }
}
