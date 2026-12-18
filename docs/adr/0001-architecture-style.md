# ADR 0001: Architecture style: hexagonal modular monolith, then worker services

- Status: Accepted (Phase 1), evolved in Phase 2
- Date: 2026-12-18
- Deciders: PayLink team (architecture lead)

## Context

PayLink moves customer money. The hard requirements are correctness (no double charge,
no negative balance, no charge without the biller), easy addition of billers, and the
busiest day of the month (100 payments per second). The team is five students with three
weeks and one laptop for deployment. A payment touches wallets, fees, fraud checks, the
biller and notifications, and the money part must be one database transaction.

## Options

| Option | For | Against |
|---|---|---|
| A. Layered monolith (controller, service, repository) | Simplest, one deployable | Business rules leak into controllers and SQL; billers and DB are hard to swap in tests |
| B. Hexagonal modular monolith (ports and adapters, one module per brief module) | One database transaction for money; the payment core depends only on ports, so it is tested with in-memory fakes and run on PostgreSQL/HTTP adapters; one deployable | Needs discipline about module boundaries; still one scaling unit |
| C. Microservices from the start (wallet, payments, billers, notifications as services) | Independent scaling and deployment | Money moves across service boundaries, so a payment needs a saga or distributed transaction; far more infrastructure than the team can run and test in three weeks |

## Decision

Option B, then evolve Notifications and Reconciliation to separate worker services (ADR 0002).

- `src/modules/payment-processing` is the hexagon. `ports.ts` declares WalletPort,
  BillerGatewayPort, FraudCheckPort, FeePort, PaymentRepositoryPort, TransactionPort, NotificationPort and others.
- Adapters live outside the core: `src/infrastructure/postgres/*` (database), `src/modules/biller-integration/*`
  (billers), `src/modules/fees`, `src/modules/fraud`, `src/modules/notifications`.
- The binding of ports to adapters is in one file, `src/app-wiring/payment-wiring.ts`.
- The payment core keeps its in-memory adapters (`fakes/in-memory-ports.ts`) for fast unit tests.

## Consequences

- One PostgreSQL transaction covers hold, capture, release and the state change, so the ledger can never
  disagree with the payment state.
- The ElectroCo v2 change and a new biller touch only `src/modules/biller-integration` (see
  `docs/change-request-electroco-v2.md` and hard case 8).
- The API scales by running more identical containers behind a load balancer; the database is the shared limit.
- Notifications and reconciliation do not need to scale with the API, and their failures must not slow
  payments, which is why they become separate processes (ADR 0002).
