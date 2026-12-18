---
title: "PayLink: Phase 2 Final Report"
subtitle: "Team ZAMS · Bill-payment and wallet backend · NestJS, PostgreSQL, Docker, GitHub Actions"
date: "18 December 2026"
---

# 1. Team and roles

Roles rotate between phases (brief section 7). **Team: fill in who led what in Phase 2.**

| Member | Student ID | Phase 2 role |
|---|---|---|
| Mohamed Hussein Ahmed Abu Alnaga | 20242279 | _(e.g. architecture lead)_ |
| Ziad Mohamed Saied Osman | 20240218 | _(e.g. requirements and product lead)_ |
| Abdelrahman Tarek Mahmoud | 20240306 | _(e.g. quality and DevOps lead)_ |
| Seif Eldin Samir Ahmed | 20242177 | _(role)_ |
| Ali Samy Mohamed | 20240344 | _(role)_ |

Repository: `https://github.com/mohamed4-5/PayLink`, tag `final`. Run it with
`docker compose up --build` (README). Demo video: _(link)_.

# 2. What was delivered

| Brief item (section 4, Phase 2) | Where |
|---|---|
| 1. Working system: 6 required modules + Fraud and Reconciliation, PostgreSQL, 3 mock billers (+ NetCo), OpenAPI | `src/`, `mock-billers/`, `docs/openapi.yaml`, Swagger UI at `/docs` |
| 2. Tests, TDD evidence, coverage > 70 %, one test per hard case | Section 5 of this report |
| 3. Five design patterns with notes | `docs/patterns.md` (six patterns), section 4 |
| 4. Three ADRs, quality analysis, event-driven evolution | `docs/adr/0001-0003`, `docs/quality-analysis.md`, section 3 |
| 5. ElectroCo v2 change request | `docs/change-request-electroco-v2.md`, section 7 |
| 6. Pipeline and local deployment with health check and rollback | `.github/workflows/ci.yml`, `scripts/deploy.sh`, `scripts/rollback.sh`, section 6 |
| 7. Deployment comparison | `docs/deployment-comparison.md`, section 8 |
| 8-10. Report, demo, prompt log, README | this file, `docs/demo-script.md`, `docs/prompt-log.md`, `README.md` |

Minimum requirements check (section 3): 8 modules; 30 user stories (Phase 1); 16 tables with migrations
in `migrations/`; 37 documented REST operations; asynchronous flows (TopUpNet callbacks, outbox events
to two worker services); 6 patterns; ADRs; Dockerfile per runnable component (API/workers image,
mock-billers image) and one compose file; pipeline that builds, lints, tests, reports coverage, builds
images and deploys locally.

# 3. Architecture overview

![Phase 2 architecture](design/imgs/07-architecture.png)

**Style (ADR 0001).** A hexagonal modular monolith. The payment core
(`src/modules/payment-processing`) contains the orchestrator and the State-pattern life cycle and
depends only on ports (`ports.ts`): wallet, biller gateway, catalog, idempotency, audit, fraud, fees,
repository, transaction, notification and clock. `src/app-wiring/payment-wiring.ts` binds each port
to its adapter: PostgreSQL adapters in `src/infrastructure/postgres`, the biller adapters, and the
fee, fraud and notification modules. The same core runs with in-memory adapters in unit tests.

**How a payment runs.** (1) Idempotency key reserved, payment created `INITIATED`, fee quoted, fraud
chain evaluated, funds held (`FUNDS_HELD`). All of this is one transaction under an advisory lock on
the customer, followed by a row lock on the customer wallet. (2) `SENT_TO_BILLER` committed. (3) The
biller is called **outside** any transaction with a 10 s timeout. (4) The result is applied in one
transaction: capture plus fee and commission (`COMPLETED`), release (`FAILED` then `REFUNDED`), or
`UNKNOWN` with the money kept on hold and the next re-query scheduled. (5) A `payment.*` event is
written to the outbox.

**Money.** Every amount is a bigint number of piasters. Balances are never stored; they are the sum of
`ledger_entries`. Every movement is a group of entries that sums to zero, which a deferred database
trigger enforces. The ledger and the audit log are append-only. System wallets (platform revenue, one
payable wallet per biller, external funding) make the bookkeeping double-entry.

**Event-driven evolution (ADR 0002).** Notifications and Reconciliation run as separate containers
(`notifications-worker`, `reconciliation-worker`) and communicate with the API only through
`outbox_events`, a transactional outbox consumed with `FOR UPDATE SKIP LOCKED`. The reconciliation
worker also runs the recovery job: it re-queries Unknown payments after 1, 5 and 15 minutes and resends
or queries payments stuck after a crash.

**Data ownership (ADR 0003).** Each table has one writing module. Only `LedgerService` inserts ledger
rows, and database triggers protect the most important rules.

**Quality analysis** (`docs/quality-analysis.md`) covers performance, availability and modifiability; the
results are in section 5.

# 4. Pattern catalogue

| Pattern | Problem | Folder | Note |
|---|---|---|---|
| Adapter | Four protocols: REST/JSON in pounds, SOAP XML with result codes, async REST with callbacks, batch CSV | `biller-integration/adapters` | AquaCo `96` maps to Unknown, not Failed |
| Factory | Choose the adapter and ElectroCo version; plug in new billers | `biller-adapter.factory.ts`, `createFeeStrategy` | Static creator table |
| Strategy | Fixed, percentage with minimum, and tiered fees | `fees/fee-policy.ts` | The promotion is a separate rule |
| State | Only the ten allowed transitions; final states | `payment-processing/payment-state-machine.ts` | Illegal transitions are refused and audited |
| Chain of Responsibility | Blocked, amount range, velocity and daily-limit checks | `fraud/fraud-rules.ts` | A new rule is a new class |
| Observer (via outbox) | SMS and push react to payment results | `notifications/*`, `events/outbox.service.ts` | 1 attempt + 3 retries, then UNDELIVERED |

`docs/patterns.md` gives, for each pattern, the problem, the code before, the prompt and AI answer, our
critique and the final code.

# 5. Tests and coverage

| Suite | Command | Result |
|---|---|---|
| Unit tests (domain, adapters, controllers with fakes) | `npm run test:cov` | **127 passed**, 17 files |
| Integration tests on PostgreSQL + mock billers, including the 8 hard cases | `npm run test:e2e` | **32 passed**, 4 files |
| Line coverage on domain logic (threshold enforced in CI) | `npm run test:cov` | **87.7 % lines**, 87.6 % statements, 77.0 % branches, 94.2 % functions |
| Smoke test against the running stack | `node scripts/smoke.mjs` | 14 / 14 checks pass |

**Hard cases (section 2.7)**, all in `test/hard-cases.e2e-spec.ts`:

| # | Situation | Test asserts |
|---|---|---|
| 1 | Same payment sent twice (also 20 times in parallel) | One payment row, one HOLD, one CHARGE; the replay returns the same reference |
| 2 | ElectroCo slower than the timeout (scaled to 1.5 s against 1 s) | HTTP 202, `UNKNOWN`, "being processed" message, money held, retry scheduled |
| 3 | AquaCo refuses with code 57 | `FAILED` then `REFUNDED`, hold released, SMS says "failed: Water account is closed" |
| 4 | Two concurrent payments, balance covers one | One `COMPLETED`, one `REJECTED` (insufficient funds); balance never negative |
| 5 | SMS provider down | Payment `COMPLETED`; SMS `UNDELIVERED` after 4 attempts; push `SENT` |
| 6 | TopUpNet calls back twice | First `APPLIED`, second `IGNORED_DUPLICATE` and audited; one charge; callback without the token gets 401 |
| 7 | Settlement file lists a payment PayLink has as Failed | Difference `PAID_AT_BILLER_NOT_COMPLETED` in the report |
| 8 | New biller (GasCo) | Only a new adapter and catalog rows through the admin API; payment `COMPLETED` |

`test/features.e2e-spec.ts` also covers roles and security, resilience with one biller down, limits,
velocity block, block and unblock, promotion and configuration changes without a redeploy, bill
inquiry, the AquaCo exact amount, agent commission and the refund that reverses it, Unknown re-query,
reconciliation of Unknown payments, the audit trail and daily totals.

**TDD evidence.** Three features have red, green and refactor commits in that order:
`test(fees)` / `feat(fees)` / `refactor(fees)`, `test(fraud)` / `feat(fraud)` / `refactor(fraud)`, and
`test(reconciliation)` / `feat(reconciliation)` / `refactor(reconciliation)`. Run `git log --oneline` to see them.

**Non-functional results.**

| NFR | Result |
|---|---|
| Correctness | 0 double charges and 0 negative balances in hard cases 1 and 4 and after 6,000 load-test payments (also 0 unbalanced ledger groups) |
| Performance | 85.5 payments/s for 60 s, 6,000 of 6,000 completed, on a shared 2-vCPU machine; target 100/s **not yet shown** (see `docs/quality-analysis.md`) |
| Resilience | With ElectroCo down, AquaCo and TopUpNet payments still succeed (test) |
| Modifiability | ElectroCo v2: 4 files, 0 outside Biller Integration |
| Auditability | Test: no payment money movement without an audit record; audit log is append-only |
| Testability | 87.7 % line coverage on domain logic, measured in CI |

# 6. Pipeline and local deployment

`.github/workflows/ci.yml` has two jobs.

1. **build-and-test**, on every push and pull request. It runs npm ci, lint (oxlint), build, unit
   tests with coverage (fails under 70 %; writes a summary table to the run page and uploads the
   report), migrations on a PostgreSQL service container, the e2e and hard-case tests, and builds
   both Docker images tagged with the commit.
2. **deploy-local**, on `main` only. It runs on a self-hosted runner on a team laptop (label
   `paylink-local`) and calls `scripts/deploy.sh <sha>`. The script builds images tagged with the
   commit, runs `docker compose up -d` (migrations run first in the one-shot `migrate` service),
   waits for `GET /health` (which checks the database), then runs the smoke test. On success the tag
   is recorded as the last good tag. On failure it rolls back automatically.

**Rollback.** `scripts/rollback.sh [tag]` restarts the app, both workers and the mock billers on the
previous image tag and checks health again. Migrations are additive and are not reverted
automatically (`npm run db:migrate -- down` by hand after review).

# 7. Change request: ElectroCo API v2

ElectroCo v2 renames fields, sends amounts in piasters and signs every request with HMAC-SHA256. The
change is one commit that touches four files, all in `src/modules/biller-integration`: the new
`electroco-v2.adapter.ts` and its spec, one switch in the factory, and two settings in the config.
`git diff --name-only` shows **0 files outside the module**. The mock ElectroCo rejects unsigned
requests with 401, and the e2e suites pay ElectroCo through v2. Setting `ELECTROCO_API_VERSION=v1`
switches back without a code change. Details: `docs/change-request-electroco-v2.md`.

# 8. Deployment comparison (summary)

| | Local compose (current) | One cloud VM + compose | Managed containers + managed PostgreSQL |
|---|---|---|---|
| Cost / month | ~0 | ~35-55 USD | ~80-200 USD |
| Scaling | None | Vertical, manual | Automatic for the API and workers |
| Risk | Highest (one laptop, no backups, billers cannot reach callbacks) | Medium (we patch and back up) | Lowest infrastructure risk; more configuration and cost to watch |

We recommend the local setup for the course, a VM for staging, and managed services for production
because of backups, a standby database and autoscaling for the busiest day. Full table:
`docs/deployment-comparison.md`.

# 9. Lessons about AI

Numbers from `docs/prompt-log.md` (Phase 2: 12 entries; tool: Claude Opus 5.5):

| Outcome | Entries |
|---|---|
| Accepted as is | 2 (17 %) |
| Accepted after fixes or with a documented risk | 7 (58 %) |
| Rejected | 3 (25 %) |
| AI output rejected or fixed, with a reason | 7 |

**Where AI helped.**

- Writing the many PostgreSQL adapters against an existing port contract.
- Turning the brief's hard cases into executable tests.
- The mock billers with failure switches.
- Finding the ledger lock that serialised every payment during load testing.

**Where AI failed or needed us.**

- **Security.** Earlier AI-written controller code trusted `customerAccountId` from the request
  body, and the callback endpoint had no authentication. Both were rejected.
- **Wrong tests.** One generated test broke a business rule (a 10,000 EGP payment from a basic
  account).
- **Hidden ordering bug.** State-history rows written in one transaction had no stable order. Only a
  database-backed test caught it.
- **Misleading names.** A class called a decorator was not one.
- **Invented evidence.** Asked to write critiques, the AI drafted mistakes that had not happened. We
  rejected them; the log must describe what actually happened.

**What we changed in how we prompt.**

- Give the port contract and the brief's numbers.
- Ask for failing tests first.
- Ask for the change as a separate commit, so the diff can be checked against the claim (as in the change request).
- Run every AI change against PostgreSQL, not only against fakes.

# 10. Known limitations and next steps

- NFR2 target of 100 payments/s was measured at 85.5/s on a shared 2-vCPU machine. Re-measure on the
  team laptop and, if needed, run two `app` replicas.
- The notification event is published right after the payment transaction commits, not inside it,
  so a crash in between loses a notification (never money). The fix is to write the outbox row in the
  same transaction.
- AquaCo XML is parsed with regular expressions that fit the mock contract. A real integration needs an XML parser.
- Callbacks use a shared token. A real TopUpNet integration should verify a signature of the body.
