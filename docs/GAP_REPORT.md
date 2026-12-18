# PayLink — Gap Report (Initial Audit)

**Audit timestamp:** 2026-12-18T23:03+02:00
**Detected stack:** NestJS 12 (TypeScript 6, ESM), Express, PostgreSQL (`pg` + `node-pg-migrate`), Vitest 4, Oxlint, Docker / Docker Compose, GitHub Actions.
**Baseline verification:**
- `npm run lint` — 0 warnings, 0 errors (45 files)
- `npm run build` — passed
- `npx vitest run --coverage` — 9 test files passed, 61 tests passed (95.23% lines on existing 4 scoped services)
- Note: Docker and local PostgreSQL are not installed in this execution environment.

---

## 1. Modules (Section 2)

| Module | Status | Evidence |
|---|---|---|
| Shared Kernel (`Money`, `AuditService`, `ConfigService`) | MISSING | No `src/shared/` module; top-up uses raw `BigInt` inline in `src/topups/topups.service.ts` |
| 1. Accounts and Wallet | PARTIAL | `src/accounts/*`, `src/wallets/*`, `src/ledger/*`, `src/topups/*` exist. Missing: wallet history endpoint, verification upgrade, block/unblock, holds/charge/release/commission DB methods on `WalletService` / `LedgerService`, agent cash top-up role check, audit logging on registration/admin actions |
| 2. Biller Catalog | MISSING | DB tables `billers` and `biller_services` exist in `migrations/1797467553254_initial-schema.js`; no NestJS module/service/controller |
| 3. Payment Processing | PARTIAL | `src/modules/payment-processing/*` has `PaymentStateMachine`, `PaymentOrchestrator`, `PaymentRecoveryService`, `PaymentController`. Currently wired to `InMemory*` fakes in `src/app.module.ts`, missing `RetryUnknownCommand`, PostgreSQL port adapters, inquiry endpoint, refund endpoints, and auth guards |
| 4. Biller Integration (`Adapter + Factory`) | MISSING | `BillerGatewayPort` interface exists in `src/modules/payment-processing/ports.ts`; no `ElectroCoAdapter`, `AquaCoAdapter`, `TopUpNetAdapter`, `BillerAdapterFactory`, or mock biller servers |
| 5. Fees and Commissions (`Strategy`) | MISSING | `FeePort` exists; no `FeeService`, `FixedFee`, `PercentageFee`, `TieredFee`, `PromotionFee`, or agent commission calculation |
| 6. Notifications (`Observer`) | MISSING | `NotificationPort` exists; no `NotificationService`, SMS/Push providers, templates, or 3x retry logic |
| 7. Fraud Checks (`Chain of Responsibility`) | MISSING | `FraudCheckPort` exists; no `FraudRule` chain (`AmountRangeRule`, `AccountBlockedRule`, `DailyLimitRule`, `VelocityRule`) |
| 8. Reconciliation | MISSING | DB tables `settlement_files`, `settlement_file_rows`, `reconciliation_differences` exist; no module/service/controller |

---

## 2. Functional Requirements (Section 3)

| ID | Priority | Requirement | Status | Evidence / Notes |
|---|---|---|---|---|
| FR-1 | Must | Register (basic level) | DONE | `src/accounts/accounts.controller.ts` (`POST /auth/register`), `src/accounts/accounts.service.ts` |
| FR-3 | Must | Wallet balance (available+held) and history | PARTIAL | `GET /wallets/me` returns balance (`src/wallets/wallets.controller.ts`); missing history endpoint |
| FR-4 | Must | Top-up (card via EXTERNAL_FUNDING, agent cash debits agent) | DONE | `src/topups/topups.service.ts`, `src/topups/topups.controller.ts` (`POST /topups`) |
| FR-5 | Must | Every balance change = ledger entry | DONE | `src/ledger/ledger.service.ts` + DB deferred trigger `ledger_group_must_balance` |
| FR-6 | Must | Admin add/edit/disable billers+services | MISSING | No catalog admin endpoints |
| FR-7 | Must | List billers + required input fields | MISSING | No catalog list endpoint |
| FR-8 | Must | Bill inquiry showing amount, fee, total | MISSING | No inquiry endpoint |
| FR-9 | Must | Pay from wallet | PARTIAL | `POST /payments` exists with in-memory ports; needs real Fee/Fraud/Biller/Wallet wiring |
| FR-10 | Must | Idempotency (24h, customer-scoped, 200 replay, 409 conflict) | PARTIAL | Implemented in `PaymentOrchestrator` + `InMemoryIdempotencyPort`; needs PG adapter & HTTP 200/409 verification |
| FR-11 | Must | Only allowed state transitions (State pattern) | DONE | `src/modules/payment-processing/payment-state-machine.ts` + `payment-state-machine.spec.ts` |
| FR-12 | Must | Hold before biller call, release on failure | PARTIAL | Orchestrator does this via `WalletPort`; needs PG/real ledger wiring |
| FR-13 | Must | Timeout -> Unknown + retry rules (1, 5, 15 min) | PARTIAL | Orchestrator + Recovery exist; missing explicit `RetryUnknownCommand` class |
| FR-14 | Must | TopUpNet async callback + ignore duplicates | PARTIAL | `POST /payments/callbacks/:billerCode` + orchestrator duplicate handling exist; missing TopUpNet mock & adapter |
| FR-15 | Must | At least 3 billers (ElectroCo, AquaCo, TopUpNet) | MISSING | No adapters or mock servers |
| FR-16 | Must | Fee rules + promotion | MISSING | No fee module |
| FR-18 | Must | Reject above single/daily limit with clear reason | MISSING | No fraud chain |
| FR-20 | Must | Support searches payment by reference + full history | PARTIAL | `GET /payments/:reference` returns payment + state history; needs auth/role guard and support search |
| FR-22 | Must | SMS + push on completion and failure | MISSING | No notifications module |
| FR-25 | Must | Audit log for every money movement & admin action | PARTIAL | `topups.service.ts` writes `audit_logs`; no shared `AuditService` across all modules |
| FR-2 | Should | Upgrade to verified | MISSING | No endpoint/service method |
| FR-17 | Should | Agent pays on behalf of customer & earns commission | PARTIAL | `PaymentOrchestrator` accepts `agentAccountId` and calls `creditAgentCommission`; needs real fee/commission + auth wiring |
| FR-19 | Should | Velocity block (5 in 60s -> block 10m) | MISSING | No `VelocityRule` |
| FR-21 | Should | Support block/unblock | MISSING | No endpoints |
| FR-23 | Should | Notification retry 3x then UNDELIVERED | MISSING | No notifications module |
| FR-24 | Should | Admin edits fee/limit config without redeploy | MISSING | No `ConfigService` or admin config endpoints |
| FR-26 | Should | Daily reconciliation report from settlement file | MISSING | No reconciliation module |
| FR-27 | Could | Refund request of completed payment + support approval | MISSING | DB table `refund_requests` exists; no service/endpoints |
| FR-28 | Could | Admin daily totals | MISSING | No reporting endpoint |

---

## 3. Technical Requirements (Section 4)

| Requirement | Status | Evidence / Notes |
|---|---|---|
| PostgreSQL schema >= 10 tables + migrations | DONE | `migrations/1797467553254_initial-schema.js` defines 15 tables matching `06-er-diagram.puml`, append-only triggers, zero-sum trigger |
| >= 20 REST endpoints + OpenAPI (`/docs`, `/openapi.json`, `/docs/openapi.json`) | PARTIAL | Currently 7 endpoints (`/health`, `/auth/register`, `/auth/login`, `/auth/me`, `/wallets/me`, `/topups`, `/payments`, `/payments/callbacks/:billerCode`, `/payments/:reference` = 9). No OpenAPI |
| Auth (JWT) + role checks | PARTIAL | `JwtAuthGuard`, `RolesGuard`, `@Roles()` exist (`src/accounts/`). Not applied to payments |
| >= 5 design patterns mapped to folders | PARTIAL | Only State (`payment-state-machine.ts`) exists so far |
| Modular monolith + event-driven Notifications & Reconciliation | MISSING | No event bus / broker / worker container |
| Dockerfile per runnable component + single `docker-compose.yml` | PARTIAL | Single app `Dockerfile` and `db`+`app` `docker-compose.yml`; no mock biller Dockerfiles, no broker, no worker |
| CI/CD GitHub Actions (lint, build, test, cov >= 70%, Docker, CD deploy) | PARTIAL | `.github/workflows/ci.yml` runs lint, build, test, migrate, e2e, docker build. Missing coverage threshold check and CD deploy job |
| Wallet row lock (`SELECT ... FOR UPDATE`) | DONE | `src/ledger/ledger.service.ts` lines 107-118 lock wallets in sorted order |
| TDD commits (red/green/refactor) on >= 3 features | MISSING | Need real red/green/refactor commit sequences |

---

## 4. The 8 Hard Cases (Section 5)

| # | Hard Case | Status |
|---|---|---|
| 1 | Duplicate payment (same idempotency key) | PARTIAL (exists in `payment-orchestrator.spec.ts`, needs explicit `test_hard_case_1_duplicate_payment`) |
| 2 | ElectroCo 12s timeout -> Unknown (202), funds held | PARTIAL (orchestrator tests timeout, needs explicit hard-case test with adapter/mock) |
| 3 | AquaCo refuses -> Failed, hold released (Refunded), SMS | MISSING (no AquaCo adapter/notification) |
| 4 | Two simultaneous payments, balance covers one | PARTIAL (orchestrator has concurrency test, needs explicit hard-case test) |
| 5 | SMS provider down -> Completed, retried 3x then UNDELIVERED | MISSING |
| 6 | TopUpNet duplicate callback -> completes once, ignored & logged | PARTIAL (needs explicit hard-case test with TopUpNet adapter) |
| 7 | Settlement file lists Failed payment -> `FAILED_IN_FILE` | MISSING |
| 8 | Add new biller -> only new adapter + config | MISSING |

---

## 5. Change Request & Docs (Sections 5b, P4, 9)

| Item | Status |
|---|---|
| ElectroCo API v2 (field names, piasters, HMAC signing, diff proof doc) | MISSING |
| ADRs (>= 3 in `/docs/adr/`) | MISSING |
| Quality analysis (`/docs/quality-analysis.md`) | MISSING |
| Deployment comparison (`/docs/deployment-comparison.md`) | MISSING |
| Design pattern notes (`/docs/patterns.md`) | MISSING |
| Prompt log (`/docs/prompt-log.md`) | MISSING |
| README two-command run | PARTIAL (currently `# PayLink`) |
| Final report skeleton (`/docs/final-report.md`) | MISSING |
| Demo script (`/docs/demo-script.md`) | MISSING |
| Known gaps (`/docs/known-gaps.md`) | MISSING |
