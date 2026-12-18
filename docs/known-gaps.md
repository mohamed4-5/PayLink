# PayLink — Known Gaps & Environment Limitations

Honest record of everything not completed or not executed locally before the Friday 18 Dec 2026 midnight deadline.

## 1. Environment & Infrastructure Constraints

- **Docker & Local PostgreSQL Unavailable Locally:** Docker Desktop and a local PostgreSQL server are not installed in the Windows execution environment where the code was finalized (`docker --version` returned command not found). Local TCP port binding (`127.0.0.1`) is also blocked (`EACCES`) inside the sandbox.
  - **Impact:** `npm run db:migrate`, `npm run test:e2e`, and `docker compose up -d --build` could not be executed locally on this machine.
  - **Mitigation:** Every PostgreSQL migration (`migrations/1797467553254_initial-schema.js`, `migrations/1797500000000_seed-initial-data.js`), `Dockerfile`, `Dockerfile.worker`, `docker-compose.yml`, and `.github/workflows/ci.yml` (which provisions `postgres:16-alpine`, runs migrations, runs E2E tests, and runs `docker compose up -d --build --wait` + health check on `main`) is committed and ready for GitHub Actions / Docker execution.

## 2. Functional & Technical Gaps

1. **PostgreSQL Port Adapters for `PaymentModule` (`InMemory*` vs Postgres):**
   - `AccountsService`, `WalletsService`, `LedgerService`, `TopupsService`, `BillerCatalogService`, `FraudService` (`PostgresFraudDataSource`), `NotificationService`, `ReconciliationService`, `AuditService`, and `ConfigService` all include full parameterized PostgreSQL queries and `SELECT ... FOR UPDATE` wallet locking.
   - However, `src/modules/payment-processing/payment.module.ts` currently wires `InMemory*` default ports in `AppModule` rather than dedicated `PostgresPaymentRepositoryPort` / `PostgresWalletPort` adapter classes wrapping `LedgerService` and `payments` SQL tables. Recorded honestly so E2E payment persistence against PostgreSQL is a clear next step.
2. **Load Test Against Live Docker Mocks (Step 2.F):**
   - Because Docker and localhost TCP sockets are unavailable in this environment, the 60-second HTTP load test against live mock containers (`node test/load-test.mjs --url=http://localhost:3000 --duration=60 --rps=100`) was **not** executed locally.
   - An in-process benchmark (`node test/load-test.mjs --duration=5 --rps=100`) WAS executed against `PaymentOrchestrator` + `ElectroCoAdapter` (HMAC-SHA256) + `FeeService` + `NotificationService` + `InProcessEventBus` (with stubbed `fetch` and in-memory ports): **500/500 requests succeeded in 5.03s = 99.36 req/s (p50 = 14.94 ms, p95 = 18.54 ms, p99 = 18.84 ms)**.
3. **Redis Streams Worker Live Verification (Step 2.E):**
   - `EventsModule`, `InProcessEventBus`, `RedisStreamsEventBus` (RESP2 TCP client), `src/worker.ts`, and `Dockerfile.worker` are implemented, compiled, and unit-tested (`event-bus.spec.ts` with `sendCommand` spy), and configured in `docker-compose.yml` (`redis:7-alpine` + `worker`).
   - End-to-end message delivery through a live `redis:7-alpine` container was not executed locally due to missing Docker.
4. **Completed-Payment Refund (`FR-27`) Ledger Reversal Wiring:**
   - `AdminOperationsService.createRefundRequest` and `decideRefundRequest` persist `PENDING`/`APPROVED`/`REJECTED` requests and keep `Payment.state === COMPLETED`, while `LedgerService` supports `REFUND` / `COMMISSION_REVERSAL` entries; full automatic ledger debit/credit inside `decideRefundRequest` when `APPROVED` is partial.
5. **Optional Stretch Scope:**
   - `NetCoBatchAdapter` (noted as optional stretch scope in `02-domain-class.puml`) was not implemented.
6. **Human-Only Deliverables Remaining:**
   - 8-minute demo video recording.
   - Final PDF export of the report.
   - GitHub branch protection rules on `main` (require PR + passing CI).
   - Adding instructor and TAs as repository collaborators.
