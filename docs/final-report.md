# PayLink — Final Year-Work Report (Skeleton)

## 1. Executive Summary & System Overview
PayLink is an Egyptian fintech bill-payment and double-entry wallet backend built with **NestJS 12 (TypeScript 6, ESM)**, **Express**, **PostgreSQL 16** (`pg` + `node-pg-migrate`), **Vitest 4**, **Oxlint**, **Redis 7 Streams**, and **Docker Compose**.

Core invariants enforced across all modules:
- **Integer Piaster Money (`Money`):** All monetary math uses `bigint` piasters with half-up basis-point rounding—zero floating-point math.
- **Double-Entry Append-Only Ledger:** Wallets have no stored `balance` column; balances (`AVAILABLE` and `HELD`) are derived from `SUM(ledger_entries.amount_piasters)`, guarded by a deferred zero-sum SQL trigger and `SELECT ... FOR UPDATE` row locking in sorted order.
- **Strict Payment State Machine:** 8 states (`INITIATED`, `FUNDS_HELD`, `SENT_TO_BILLER`, `UNKNOWN`, `FAILED`, `COMPLETED`, `REJECTED`, `REFUNDED`); `UNKNOWN` is never auto-refunded.

## 2. Architecture Overview
- **Style:** Modular Monolith with Ports & Adapters (`src/modules/*`, `src/accounts`, `src/wallets`, `src/ledger`, `src/topups`, `src/shared`), plus optional asynchronous **Event Bus** (`RedisStreamsEventBus` + `src/worker.ts`) for Notifications and Reconciliation telemetry.
- **Design Source of Truth:** Aligned with `docs/design/01-use-case.puml` through `06-er-diagram.puml` (15 PostgreSQL tables).
- **External Billers (3 + Mock Servers):**
  - `ElectroCo` (REST/JSON v2 in integer piasters, HMAC-SHA256 signed)
  - `AquaCo` (SOAP/XML, `requireExactAmount: true`)
  - `TopUpNet` (Asynchronous REST/JSON returning `202` -> `UNKNOWN` + callback deduplication)

## 3. Design Pattern Catalogue
Detailed before/after refactorings and prompts are in [docs/patterns.md](patterns.md):
1. **State** (`src/modules/payment-processing/payment-state-machine.ts`)
2. **Strategy** (`src/modules/fees/fee-strategies.ts`)
3. **Chain of Responsibility** (`src/modules/fraud/fraud.service.ts`)
4. **Adapter + Factory** (`src/modules/biller-integration/`)
5. **Observer + Event Bus** (`src/modules/notifications/`, `src/modules/events/`)
6. **Command** (`src/modules/payment-processing/retry-unknown.command.ts`)
7. **Ports & Adapters** (`src/modules/payment-processing/ports.ts`)

## 4. ElectroCo API v2 Change Request (Architectural Isolation)
Migrating ElectroCo from v1 (pounds, unsigned) to v2 (piasters, renamed fields `/v2/bills/*`, HMAC-SHA256 signed via `ConfigService`) required changes **only** to `electroco.adapter.ts`, `config.service.ts`, `mocks/electroco/server.mjs`, and ElectroCo tests (`docs/change-request-electroco-v2.md`).

## 5. Testing, Hard Cases, and Measured Coverage
- **Unit & Integration Suite (`npm run test:cov`):** **22 test files, 108 tests passed**, **0 lint warnings/errors**.
- **Measured Domain Coverage (Vitest V8):** **80.64% Statements**, **67.80% Branches**, **86.29% Functions**, **81.09% Lines** (CI enforces `>= 70%` lines/statements/functions in `vitest.config.ts`).
- **All 8 Hard Cases (`test/hard-cases.spec.ts`):** 8/8 passing (`test_hard_case_1_duplicate_payment` through `test_hard_case_8_add_new_biller_adapter_and_config_only`).
- **In-Process Load Benchmark (`test/load-test.mjs --duration=5 --rps=100`):** 500/500 completed in 5.03s (**99.36 req/s**, p50 = 14.94 ms, p95 = 18.54 ms, p99 = 18.84 ms). *(See `docs/known-gaps.md` for Docker/HTTP load-test note.)*

## 6. CI/CD Pipeline & Rollback
- `.github/workflows/ci.yml` runs: `npm run lint` -> `npm run build` -> `npm run test:cov` (`>= 70%` gate) -> `npm run db:migrate` -> `npm run test:e2e` -> Docker build -> `deploy` job on `main` (`docker compose up -d --build --wait` + `/health`, `/openapi.json`, and mock biller health checks).
- **Rollback:** `IMAGE_TAG=<previous-sha> docker compose up -d --no-build app && curl -fsS http://localhost:3000/health` (documented in `README.md`).

## 7. Lessons About AI-Assisted Engineering
1. **Contract-first prompts & TDD pay off:** Giving the AI exact PlantUML diagrams + strict financial invariants (`bigint` piasters, zero-sum ledger, state diagram) produced clean modular code quickly.
2. **Always verify defaults and wiring:** AI migrated `ElectroCoAdapter` and the DB seed migration to v2, but missed `DEFAULT_SYSTEM_CONFIGS` in `config.service.ts`; similarly CI ran `npm test` instead of `npm run test:cov` until audited.
3. **Environment assumptions must be checked:** Sandbox restrictions (no Docker/PG, `EACCES` on local TCP bind) required separating pure unit verification from Docker/PostgreSQL integration and documenting gaps honestly in `docs/known-gaps.md`.
