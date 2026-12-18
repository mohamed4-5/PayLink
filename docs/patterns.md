# PayLink — Design Pattern Catalogue

## Pattern-to-Folder Mapping

| # | Pattern | Module / Folder | Key Files |
|---|---|---|---|
| 1 | **State** | `src/modules/payment-processing/` | `payment-state-machine.ts`, `payment-orchestrator.ts` |
| 2 | **Strategy** | `src/modules/fees/` | `fee-strategies.ts`, `fee.service.ts` |
| 3 | **Chain of Responsibility** | `src/modules/fraud/` | `fraud.service.ts` (`FraudRule`, `AmountRangeRule`, `AccountBlockedRule`, `DailyLimitRule`, `VelocityRule`) |
| 4 | **Adapter + Factory** | `src/modules/biller-integration/` | `biller-adapter.interface.ts`, `biller-adapter.factory.ts`, `adapters/electroco.adapter.ts`, `adapters/aquaco.adapter.ts`, `adapters/topupnet.adapter.ts` |
| 5 | **Observer + Event Bus** | `src/modules/notifications/`, `src/modules/events/` | `notification.service.ts` (`PaymentObserver`), `event-bus.ts` (`InProcessEventBus`, `RedisStreamsEventBus`) |
| 6 | **Command** | `src/modules/payment-processing/` | `retry-unknown.command.ts`, `payment-recovery.service.ts` |
| 7 | **Ports & Adapters (Hexagonal)** | `src/modules/payment-processing/` | `ports.ts`, `fakes/in-memory-ports.ts` |

---

## Pattern 1: State (`PaymentStateMachine`)

### Problem
A bill payment transitions across 8 lifecycle states (`INITIATED`, `FUNDS_HELD`, `SENT_TO_BILLER`, `UNKNOWN`, `FAILED`, `COMPLETED`, `REJECTED`, `REFUNDED`). Hardcoding `if/else` status checks inside the orchestrator risks illegal transitions such as auto-refunding an `UNKNOWN` payment or mutating a `COMPLETED` payment.

### Code Before
```ts
// Fragile status checks scattered across handlers
if (payment.state === 'FAILED' || payment.state === 'UNKNOWN') {
  payment.state = 'REFUNDED'; // Bug: Unknown must NEVER be auto-refunded!
}
```

### AI Refactoring Prompt
> Refactor payment lifecycle transitions into a GoF State pattern (`PaymentStateMachine`) matching `docs/design/05-state-payment.puml`, where `Completed`, `Rejected`, and `Refunded` are final states, `Unknown` can only transition to `Completed` or `Failed`, and illegal transitions throw `IllegalStateTransitionError`.

### Critique
The initial implementation was clean (`BasePaymentState` with `eventMap`), and we verified `Refunded` is reachable **only** from `Failed` (`Failed -> Refunded`). One catch: `Completed` refunds (`FR-27`) must **not** mutate payment state; they are handled via `RefundRequest` + `REFUND` ledger entries, which the state machine enforces by making `Completed` final.

### Final Code (`src/modules/payment-processing/payment-state-machine.ts`)
```ts
export interface PaymentState {
  readonly status: PaymentStatus;
  readonly isFinal: boolean;
  canTransitionTo(target: PaymentStatus): boolean;
  transitionTo(target: PaymentStatus, paymentId?: string): PaymentState;
  onEvent(event: PaymentEvent, paymentId?: string): PaymentState;
}
```

---

## Pattern 2: Strategy (`FeeStrategy`)

### Problem
Each biller category has a different fee calculation (`ELECTRICITY` and `WATER` fixed 2.50 EGP, `TOPUP` 1.5% with 1.00 EGP minimum, `INTERNET` tiered 2.00/4.00 EGP) plus optional time-bounded zero-fee promotions configured in `system_configs`.

### Code Before
```ts
// Inline switch inside payment flow using floating-point numbers
if (category === 'TOPUP') {
  fee = Math.round(Math.max(amount * 0.015, 100)); // floating-point risk
}
```

### AI Refactoring Prompt
> Extract fee calculation into `FeeStrategy` implementations (`FixedFeeStrategy`, `PercentageFeeStrategy`, `TieredFeeStrategy`, `PromotionFeeStrategy`) using `Money` integer piaster arithmetic and basis-point half-up rounding, driven by `ConfigService` (`fee_rules`, `promotion`).

### Critique
During TDD refactoring (commit `ae9dc8b`), the first draft had `PromotionFeeStrategy` duplicating date parsing and config lookup inline inside `FeeService`. Extracting `fee-strategies.ts` and delegating `isPromotionActive()` kept `FeeService` focused solely on config resolution and strategy composition, with 100% line coverage on `fee-strategies.ts`.

### Final Code (`src/modules/fees/fee-strategies.ts`)
```ts
export class PercentageFeeStrategy implements FeeStrategy {
  constructor(private readonly rateBps: number, private readonly minFee: Money) {}
  fee(amount: Money): Money {
    return Money.max(amount.bps(this.rateBps), this.minFee);
  }
}
```

---

## Pattern 3: Chain of Responsibility (`FraudRule`)

### Problem
Before holding funds, every payment must pass ordered fraud and limit checks: amount min/max bounds, account block status, `Africa/Cairo` daily cumulative limit (`BASIC` vs `VERIFIED`), and velocity limit (5 attempts in 60s -> 10m block).

### Code Before
```ts
// Monolithic pre-check function mixing SQL queries, timezone math, and business rules
async function validatePayment(ctx) { /* 150 lines of nested if/else */ }
```

### AI Refactoring Prompt
> Implement `FraudRule` as an abstract Chain of Responsibility (`AmountRangeRule -> AccountBlockedRule -> DailyLimitRule -> VelocityRule`) reading thresholds from `ConfigService`, computing daily spend from `Africa/Cairo` midnight, and short-circuiting with `blockAccountUntil` on velocity breach.

### Critique
In commit `6ede717`, we spotted duplicated `Africa/Cairo` day-boundary calculation between `fraud.service.ts` and `admin.module.ts`, so we extracted `getStartOfDayInTimezone()` into `src/shared/cairo-time.ts`. Also verified `DailyLimitRule` sums `bill_amount` (`amount_piasters`), not fee.

### Final Code (`src/modules/fraud/fraud.service.ts`)
```ts
export abstract class FraudRule {
  private next: FraudRule | null = null;
  setNext(rule: FraudRule): FraudRule { this.next = rule; return rule; }
  async check(ctx: FraudRuleContext): Promise<FraudVerdict> {
    const verdict = await this.evaluate(ctx);
    if (!verdict.passed) return verdict;
    return this.next ? this.next.check(ctx) : { passed: true };
  }
  protected abstract evaluate(ctx: FraudRuleContext): Promise<FraudVerdict>;
}
```

---

## Pattern 4: Adapter + Factory (`BillerAdapter` & `BillerAdapterFactory`)

### Problem
PayLink integrates heterogeneous external billers: ElectroCo (REST/JSON v2 in piasters + HMAC-SHA256), AquaCo (SOAP/XML requiring exact bill amount), and TopUpNet (asynchronous REST/JSON with callbacks). Adding a new biller or upgrading ElectroCo v1 -> v2 must not touch payment orchestration.

### Code Before
```ts
// Direct protocol branching inside PaymentOrchestrator
if (billerCode === 'ELECTROCO') { /* REST fetch */ }
else if (billerCode === 'AQUACO') { /* SOAP XML build & parse */ }
```

### AI Refactoring Prompt
> Implement `BillerAdapter` (`inquire`, `pay`, `query`) behind `BillerAdapterFactory`, with `ElectroCoAdapter`, `AquaCoAdapter`, and `TopUpNetAdapter`. Then migrate `ElectroCoAdapter` to v2 (piasters, renamed fields, HMAC-SHA256) without modifying any other module.

### Critique
The pattern proved its worth during the ElectroCo v2 change request (`docs/change-request-electroco-v2.md`): `git diff --stat` shows only `electroco.adapter.ts`, `config.service.ts`, `mocks/electroco/server.mjs`, and ElectroCo tests changed—zero edits to `PaymentOrchestrator`, `FeesModule`, or `WalletService`. We also caught that `config.service.ts` still defaulted `ELECTROCO.apiVersion` to `'v1'` without `signingSecret` and fixed it.

### Final Code (`src/modules/biller-integration/biller-adapter.factory.ts`)
```ts
@Injectable()
export class BillerAdapterFactory {
  private readonly registry = new Map<string, BillerAdapter>();
  register(adapter: BillerAdapter): void {
    this.registry.set(adapter.billerCode.trim().toUpperCase(), adapter);
  }
  forBiller(code: string): BillerAdapter { /* lookup or throw */ }
}
```

---

## Pattern 5: Observer + Event Bus (`PaymentObserver` & `EventBusPort`)

### Problem
Payment completion or failure must trigger SMS and Push notifications (with 3x retry -> `UNDELIVERED`), yet notification outages must never fail or roll back a payment. In multi-container deployment, notifications and reconciliation events should flow asynchronously via a message broker.

### Code Before
```ts
// Direct synchronous SMS HTTP call inside payment transaction
await smsGateway.send(customerPhone, msg); // Outage rolls back payment!
```

### AI Refactoring Prompt
> Decouple notifications using `PaymentObserver` (`NotificationService`) behind `NotificationPort` with 3x retry and `UNDELIVERED` terminal status, plus an `EventBusPort` (`InProcessEventBus` for tests/dev and `RedisStreamsEventBus` for Docker worker deployment).

### Critique
Initial unit test for `RedisStreamsEventBus` attempted to bind a real `node:net` socket on `127.0.0.1`, which failed with `EACCES` inside the restricted sandbox. We kept `RedisStreamsEventBus` pure TCP RESP2 (`encodeRespCommand` / `parseStreamEntries`) and tested publishing by spying on `sendCommand`, plus verifying async `EVENT_BUS_ASYNC` -> `EVENT_BUS_WORKER` delivery via `InProcessEventBus`.

### Final Code (`src/modules/events/event-bus.ts` & `src/modules/notifications/notification.service.ts`)
```ts
export interface EventBusPort {
  publish(event: DomainEvent): Promise<void>;
  subscribe(topic: DomainEventTopic, handler: DomainEventHandler): () => void;
}
```

---

## Pattern 6: Command (`RetryUnknownCommand`)

### Problem
`UNKNOWN` payments (from ElectroCo timeouts or TopUpNet async `202`) must be re-queried on a configurable schedule (1, 5, 15 minutes) without ever auto-refunding, and each retry attempt should be encapsulated for scheduler invocation and testing.

### Code Before
```ts
// Ad-hoc loop calling biller query directly without state-machine coordination
```

### AI Refactoring Prompt
> Add `RetryUnknownCommand` encapsulating `(orchestrator, paymentId, attempt, asOf)` with attempt bounds `[1..3]` and delegating execution to `PaymentOrchestrator.queryAndResolvePayment`.

### Critique
Simple, 23-line Command class with 100% test coverage (`retry-unknown.command.spec.ts`), directly matching `02-domain-class.puml` (`RetryUnknownCommand`).

### Final Code (`src/modules/payment-processing/retry-unknown.command.ts`)
```ts
export class RetryUnknownCommand {
  constructor(
    private readonly orchestrator: Pick<PaymentOrchestrator, 'queryAndResolvePayment'>,
    readonly paymentId: string,
    readonly attempt: number,
    private readonly asOf?: Date,
  ) {
    if (attempt < 1 || attempt > 3) throw new Error(`...`);
  }
  async execute(): Promise<PaymentRecord> {
    return this.orchestrator.queryAndResolvePayment(this.paymentId, this.asOf);
  }
}
```
