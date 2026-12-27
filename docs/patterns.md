# Design patterns catalogue

Six patterns, each applied for a problem from the brief. For each: the problem, the code before, the
AI refactoring prompt and answer, our critique of the answer, and the final code.

> **Team action before submission:** the critiques below record real problems found in the AI output
> during this work. Read them, check them against the code, and rewrite them in your own words (the
> discussion will ask you about them). For the State pattern, add the prompt Ali used in commit `dc0e1cf`.

## Pattern map

| Pattern | Problem it solves | Where (folders / files) |
|---|---|---|
| Adapter | Four billers with four protocols (REST JSON, SOAP XML, async REST, batch CSV) | `src/modules/biller-integration/adapters/*.adapter.ts`, interface `biller-adapter.ts` |
| Factory | One place decides which adapter (and which ElectroCo API version) serves a biller | `src/modules/biller-integration/biller-adapter.factory.ts`; `createFeeStrategy` in `src/modules/fees/fee-policy.ts` |
| Strategy | Fixed, percentage-with-minimum and tiered fees, plus promotions | `src/modules/fees/fee-policy.ts`, used by `fees.service.ts` |
| State | Payment life cycle with only the allowed transitions (brief 2.5) | `src/modules/payment-processing/payment-state-machine.ts` |
| Chain of Responsibility | Fraud checks: blocked, amount range, velocity, daily limit | `src/modules/fraud/fraud-rules.ts`, used by `fraud.service.ts` |
| Observer (event-driven) | Payment results trigger SMS/push without the payment knowing about them | `src/modules/notifications/notification-publisher.ts` (subject side), `notification-dispatcher.service.ts` + `notification-channels.ts` (observers), `src/modules/events/outbox.service.ts` |
| Ports and adapters (architecture) | Payment core independent of database and billers | `src/modules/payment-processing/ports.ts`, `src/infrastructure/postgres/*`, `src/app-wiring/payment-wiring.ts` |

How the prompts were run: the Phase 2 work was done in one session with Claude (Anthropic, Claude Opus 5.5).
The structured prompt for each pattern below is the instruction the AI worked from; the answer summary is
what it produced first; the critique lists what was wrong, unnecessary or risky and how it was fixed.

---

## 1. Strategy: fee calculation

**Problem.** Section 2.6 has three fee shapes (fixed 2.50 EGP; 1.5% with a 1 EGP minimum; tiered 2/4 EGP
around 200 EGP) and a promotion that sets the fee to 0 for one biller between two dates. Values must be
configurable without redeploying.

**Code before** (`fakes/in-memory-ports.ts`, Phase 1 placeholder):

```ts
async quote(request: FeeQuoteRequest): Promise<FeeQuote> {
  const feePiasters =
    this.fixedFeeOverridePiasters !== null
      ? this.fixedFeeOverridePiasters
      : (request.amountPiasters * this.feeBps + 5_000n) / 10_000n;   // one flat 2% for everything
  ...
}
```

**Prompt.**
> Role: senior TypeScript developer. Context: NestJS payment backend, money in bigint piasters, fee rules in
> brief 2.6 (fixed, percentage with minimum, tiered, promotion by biller and dates, agent commission 40% of
> the fee). Constraints: no floating point; rules come from a JSON config row; adding a fee type must not
> change existing classes. Output: a Strategy-based `FeePolicy` with a factory from config, plus the tests
> first (TDD). Example: 350.00 EGP electricity -> fee 2.50, total 352.50.

**AI answer (summary).** Test file first (11 cases), then `FixedFeeStrategy`, `PercentageFeeStrategy`,
`TieredFeeStrategy`, a `PromotionFeeDecorator`, `createFeeStrategy` factory and `FeePolicy.fromConfig`.

**Critique.**
- The class called `PromotionFeeDecorator` was **not a decorator**: it does not wrap a `FeeStrategy`, it
  only answers "does the promotion apply?". The name would mislead a reader (and an examiner). Renamed in
  the comments to "promotion rule"; kept as a separate rule because the promotion depends on biller and date,
  which a strategy's `feeFor(amount)` does not receive.
- Half-up rounding `(x * bps + 5000) / 10000` was duplicated for the percentage fee and the commission.
  Extracted to `basisPointsOf` in `src/shared/money.ts` (TDD refactor commit).
- Kept deliberately simple: the policy is rebuilt from `system_configs` on every quote (no cache), because
  FR-24 requires the next payment to use a changed value.

**Final code** (`src/modules/fees/fee-policy.ts`):

```ts
export interface FeeStrategy { readonly kind: string; feeFor(amountPiasters: bigint): bigint; }

export class PercentageFeeStrategy implements FeeStrategy {
  feeFor(amountPiasters: bigint): bigint {
    const fee = basisPointsOf(amountPiasters, this.rateBps);
    return fee < this.minFeePiasters ? this.minFeePiasters : fee;
  }
}

export function createFeeStrategy(rule: FeeRuleConfig): FeeStrategy { /* FIXED | PERCENTAGE | TIERED */ }

quote(request) {
  const strategy = this.strategies.get(request.category.toUpperCase());
  const promotionApplied = this.promotion?.applies(request.billerCode, request.at) ?? false;
  const feePiasters = promotionApplied ? 0n : strategy.feeFor(request.amountPiasters);
  ...
}
```

TDD evidence: commits `test(fees) ... (TDD red)`, `feat(fees) ... (TDD green)`, `refactor(fees) ... (TDD refactor)`.

---

## 2. Chain of Responsibility: fraud checks

**Problem.** Step 4 of a payment runs several independent checks (blocked account, single-payment range,
velocity 5 per 60 s with a 10-minute block, daily limit by verification level). New rules will be added.

**Code before** (`InMemoryFraudCheckPort.evaluate`):

```ts
if (this.blockedAccounts.has(context.customerAccountId)) return { passed: false, ruleName: 'AccountBlockedRule', ... };
if (context.amountPiasters < this.minAmountPiasters || context.amountPiasters > this.maxAmountPiasters) return { ... };
if (this.dailyLimitPiasters !== null) { ... }
return { passed: true };            // no velocity rule at all, no verified/basic difference
```

**Prompt.**
> Role: backend developer. Context: fraud checks in brief 2.6 and requirements decisions #1-#5 (count all
> non-rejected payments today in Africa/Cairo; every attempt counts for velocity; the 6th payment is rejected and
> the account blocked for 10 minutes). Constraints: pure domain logic, facts loaded by the adapter, rules in a
> chain so a new rule is a new class. Output: failing tests first, then `FraudRule` base class and four rules.

**AI answer (summary).** Tests, then an abstract `FraudRule` with `setNext` / `evaluate` / `check`,
four rules and `buildFraudChain`.

**Critique.**
- **Wrong test** in the AI's first answer: it expected a 10,000 EGP payment to pass for a *basic*
  account, but 10,000 EGP is above the basic daily limit (5,000 EGP), so the chain correctly rejected it.
  The boundary test now uses a verified account (see the amended green commit).
- Rejection messages hard-coded "5 EGP" and "10,000 EGP" while the limits come from configuration, so
  an admin change would make the messages lie. Fixed in the refactor commit (`piastersToEgp(limit)`).
- Checked, not changed: the velocity block (`blocked_until`) is written by the fraud adapter inside the
  payment transaction, so the Rejected payment, the block and its audit record commit together, as the
  `FraudCheckPort` contract requires.

**Final code** (`src/modules/fraud/fraud-rules.ts`):

```ts
export abstract class FraudRule {
  private next: FraudRule | null = null;
  setNext(rule: FraudRule): FraudRule { this.next = rule; return rule; }
  evaluate(request: FraudRequest, facts: FraudFacts): RuleVerdict {
    const rejection = this.check(request, facts);
    if (rejection) return { passed: false, ruleName: this.name, ...rejection };
    return this.next ? this.next.evaluate(request, facts) : { passed: true };
  }
  protected abstract check(request: FraudRequest, facts: FraudFacts): Omit<RuleVerdict, 'passed' | 'ruleName'> | null;
}

export function buildFraudChain(limits: FraudLimits): FraudRule {
  const head = new AccountBlockedRule();
  head.setNext(new AmountRangeRule(limits)).setNext(new VelocityRule(limits)).setNext(new DailyLimitRule(limits));
  return head;
}
```

---

## 3. Adapter: one interface for four biller protocols

**Problem.** ElectroCo speaks REST/JSON in pounds, AquaCo SOAP XML with result codes, TopUpNet answers
"accepted" and calls back later, NetCo has only a daily CSV file. The payment flow must not know any of this.

**Code before** (`InMemoryBillerGatewayPort`): one fake class returning configured statuses; no real
protocol existed.

**Prompt.**
> Role: integration engineer. Context: `BillerGatewayPort` in `ports.ts` (`inquire`, `pay`, `queryStatus`,
> statuses PAID/FAILED/UNKNOWN, amounts in bigint piasters, `AbortSignal` for the 10 s timeout). The contracts
> of the four billers are in docs/biller-contracts.md. Constraints: an HTTP 5xx or network error must throw
> (so the orchestrator marks the payment Unknown and keeps the money held), a business refusal must return
> FAILED with a customer-readable reason. Output: one adapter class per biller and unit tests with a stubbed fetch.

**AI answer (summary).** `ElectroCoV1Adapter`, `AquaCoAdapter` (envelope builder + regex XML reader +
error-code table), `TopUpNetAdapter` (with `translateCallback`), `NetCoBatchAdapter`.

**Critique.**
- Risk reviewed: AquaCo code `96` (system error) must not be treated as a refusal, because AquaCo may have
  taken the money; it maps to UNKNOWN so only a definite refusal releases the hold (brief 2.5). Covered by a test.
- Risk reviewed: values are escaped before they go into the XML envelope (`xmlEscape`, tested), otherwise
  a bill field containing `<` or `&` could break or inject XML.
- Limitation accepted: XML is read with a regular expression. Enough for the fixed mock contract, not for
  arbitrary SOAP (namespaces, CDATA); a real integration should use an XML parser.
- Rejected from the Phase 1 AI code: the payment HTTP controller took `customerAccountId` from the request
  body without authentication, so anyone could pay from anyone's wallet. Replaced by
  `PaymentsApiController`, which takes the customer from the JWT (test "takes the customer from the token").

**Final code:** `src/modules/biller-integration/adapters/aquaco.adapter.ts` (`toResponse`):

```ts
const code = xmlValue(xml, 'ResultCode');
if (code === '00') return { status: 'PAID', billerReference: xmlValue(xml, 'AquaRef') ?? undefined };
if (code === '96' || code === null) return { status: 'UNKNOWN', message: 'AquaCo system error; result unknown' };
return { status: 'FAILED', errorCode: `AQUA-${code}`, message: AQUACO_ERRORS[code] ?? `AquaCo refused the payment (code ${code})` };
```

---

## 4. Factory: choosing the adapter (and the ElectroCo version)

**Problem.** Something must map a biller code to its adapter and configuration. The change request
(ElectroCo v2) and hard case 8 (new biller) should change only this module.

**Code before:** none (the in-memory gateway handled every biller).

**Prompt.**
> Context: adapters above, configuration from environment variables. Constraint: adding a biller = one new
> adapter + one registration; ElectroCo v1/v2 chosen by `ELECTROCO_API_VERSION`. Output: a factory with a
> creator table and caching, and a gateway service implementing `BillerGatewayPort` that delegates to it.

**AI answer (summary).** `ADAPTER_CREATORS` table, `BillerAdapterFactory.get()` with a cache,
`BillerGatewayService` delegating `inquire/pay/queryStatus` and translating callbacks.

**Critique.**
- Rejected from the Phase 1 AI code: the biller callback endpoint accepted any caller, so anyone could
  mark a TopUpNet payment as paid. Callbacks now need a shared token (compared with `timingSafeEqual`), and
  a test checks that a callback without it gets 401.
- Missing in the first answer: hard case 8 needs a way to plug in a new adapter without editing other
  modules; `BillerAdapterFactory.register()` was added for that.
- Design choice: the creator table is static code rather than loading classes named in the `billers` table,
  so database content can never choose which code runs.

**Final code** (`biller-adapter.factory.ts`):

```ts
export const ADAPTER_CREATORS: Readonly<Record<string, AdapterCreator>> = {
  ELECTRO_CO: (c) => c.electroCoApiVersion === 'v2'
    ? new ElectroCoV2Adapter(c.electroCoBaseUrl, c.electroCoV2Secret)
    : new ElectroCoV1Adapter(c.electroCoBaseUrl),
  AQUA_CO: (c) => new AquaCoAdapter(c.aquaCoBaseUrl),
  TOPUP_NET: (c) => new TopUpNetAdapter(c.topUpNetBaseUrl, `${c.callbackBaseUrl}/payments/callbacks/TOPUP_NET?token=...`),
  NET_CO: () => new NetCoBatchAdapter(),
};
```

---

## 5. State: the payment life cycle

**Problem.** Brief 2.5 allows exactly ten transitions; Completed, Rejected and Refunded are final; Unknown
is never refunded automatically. An illegal transition (for example Completed -> Failed from a late callback)
must be refused and logged.

**Code before:** *team to fill in* (introduced in commit `dc0e1cf`).

**Prompt:** *team to fill in* (the prompt used for commit `dc0e1cf`).

**Final code** (`payment-state-machine.ts`): one class per state, each with its own event-to-state map;
`onEvent` throws `IllegalStateTransitionError` for anything not in the map.

```ts
export class SentToBillerState extends BasePaymentState {
  readonly status = PaymentStatus.SentToBiller;
  readonly isFinal = false;
  protected readonly eventMap = new Map([
    [PaymentEvent.BillerConfirmed, PaymentStatus.Completed],
    [PaymentEvent.BillerRefused, PaymentStatus.Failed],
    [PaymentEvent.BillerTimeoutOrPending, PaymentStatus.Unknown],
  ]);
}
```

**Critique found in Phase 2.** The state classes were correct, but the database history written for the
states had no stable order: rows written in one transaction share a timestamp, so `INITIATED` and
`FUNDS_HELD` came back in random order. Hard case 3's test caught it; fixed with a `seq` column.

---

## 6. Observer: notifications as subscribers of payment events

**Problem.** A completed or failed payment must produce an SMS and a push (FR-22), retried 3 times then
marked undelivered (FR-23), and an SMS outage must not affect the payment (hard case 5).

**Code before** (orchestrator + `InMemoryNotificationPort`): the orchestrator called `notify()` and
the port sent immediately in the same request.

**Prompt.**
> Context: `NotificationPort.notify(event)` is called by the orchestrator after the payment transaction.
> Constraint: the payment module must not know about channels; delivery runs in a separate worker; retries
> 3 times with delays from configuration, then UNDELIVERED; one notification per payment, type and channel
> even if an event is processed twice. Output: a publisher implementing the port, a dispatcher, channel classes and templates.

**AI answer (summary).** `OutboxNotificationPublisher` (writes `payment.completed|failed|unknown` to the
outbox), `NotificationDispatcher` (creates one row per channel, sends, retries), `SmsChannel`, `PushChannel`,
message templates.

**Critique.**
- Ambiguity resolved: "retried 3 times" means 1 first attempt + 3 retries, so a message is marked
  undelivered after 4 attempts (`attempts > maxRetries`); the hard-case-5 test asserts exactly that.
- Risk accepted and documented (ADR 0002): the orchestrator publishes the event right after the payment
  commits, not inside the transaction, so a crash between the two loses one notification (never money).
- The unique index `(payment_id, type, channel)` makes the worker safe if the same event is delivered twice.

**Final code** (`notification-dispatcher.service.ts`):

```ts
for (const channel of channelsFor(payload.type)) {
  await this.database.query(
    `INSERT INTO notifications (payment_id, recipient_account_id, type, channel, message, status, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, 'PENDING', NOW())
     ON CONFLICT (payment_id, type, channel) WHERE payment_id IS NOT NULL DO NOTHING`, ...);
}
...
const attempts = n.attempts + 1;                 // first try + retries
const exhausted = attempts > retry.maxRetries;   // 1 + 3 attempts, then UNDELIVERED
```
