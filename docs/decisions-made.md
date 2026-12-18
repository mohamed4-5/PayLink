# PayLink — Decisions Made

Autonomous engineering decisions taken while auditing and completing PayLink Phase 2 under the midnight deadline.

1. **Preserve existing stack and structure (Rule 0.1):**
   Kept NestJS 12 (TypeScript 6, ESM, `.js` relative imports), Express, `pg` + `node-pg-migrate`, Vitest 4, Oxlint, and existing `src/accounts`, `src/wallets`, `src/ledger`, `src/topups`, and `src/modules/payment-processing`.

2. **Preserve existing `payment-processing` architecture (Ports & Adapters):**
   `src/modules/payment-processing` already implements a clean State pattern (`PaymentStateMachine`), `PaymentOrchestrator`, `PaymentRecoveryService`, and ports. Instead of rewriting it, we implement real modules behind those ports (Shared Kernel, Catalog, Fees, Fraud, Biller Integration, Notifications, Reconciliation) and wire them cleanly in NestJS DI, while keeping `InMemory*` fakes for fast isolated unit tests.

3. **OpenAPI without heavy incompatible decorators:**
   Because this app uses NestJS 12 with ESM and `StandardSchemaValidationPipe` (not `class-validator`), we will generate a clean, complete OpenAPI 3.1 specification document programmatically from a dedicated OpenAPI module (`src/openapi/openapi.spec.ts`), serve the JSON at `/openapi.json` and Swagger UI HTML at `/docs` (loading Swagger UI via CDN or clean built-in interactive HTML explorer so it works offline too), and commit the generated JSON to `docs/openapi.json`. Zero extra fragile dependencies needed.

4. **Mock billers implemented as lightweight zero-dependency Node.js HTTP servers (`mocks/`):**
   Each mock biller (`electroco`, `aquaco`, `topupnet`) runs with pure `node:http` / `node:crypto` on Node 22-alpine Docker images with its own `Dockerfile`, configurable fault injection endpoints (`/_admin/fault` and request headers `x-mock-delay-ms`, `x-mock-refuse-code`, `x-mock-outage`, `x-mock-duplicate-callback`), making both Docker Compose demos and local unit/integration tests fast and deterministic.

5. **Event-driven evolution for Notifications & Reconciliation (P3):**
   Because Docker and Redis/RabbitMQ are not installed in this local execution environment, we design an abstraction `EventBusPort` with:
   - `InProcessEventBus` (default in unit tests and fallback mode), AND
   - `RedisStreamsEventBus` (real Redis Streams producer/consumer using Node TCP RESP client or `redis` package — actually zero-dependency minimal RESP client or well-structured Redis Streams transport wired when `REDIS_URL` is configured!) plus a `redis:7-alpine` service in `docker-compose.yml` and a separate `worker` container (`Dockerfile.worker`, `src/worker.ts`). Documented honestly in ADR-002.

6. **ElectroCo API v2 delivered cleanly in a dedicated commit (Section 5b):**
   First implement ElectroCo v1 (pounds, v1 field names, unsigned) and pass P0/P1 tests. Then in a dedicated commit change ONLY `src/modules/biller-integration/adapters/electroco.adapter.ts`, its tests, `mocks/electroco/*`, and ElectroCo config entries (`system_configs` seed / config defaults) to v2 (piasters, renamed fields, HMAC-SHA256 signing). Capture real `git diff --stat` into `docs/change-request-electroco-v2.md`.

7. **Daily limit timezone (`Africa/Cairo`):**
   Use `Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' })` to compute the start of the current Cairo calendar day accurately without external timezone libraries, handling DST transitions automatically.

8. **Database and Docker execution constraint:**
   Docker Desktop and local PostgreSQL are not installed in this environment. We will:
   - Keep `migrations/1797467553254_initial-schema.js` untouched (it already matches `06-er-diagram.puml` with 15 tables, append-only triggers, and deferred zero-sum constraint trigger), adding an additive seed migration `migrations/1797500000000_seed-initial-data.js` for default `system_configs`, billers, biller_services, and `BILLER_PAYABLE` wallets.
   - Ensure full PostgreSQL adapter implementations exist with parameterized SQL and `SELECT ... FOR UPDATE`.
   - Test all domain logic, concurrency, HTTP routes (via NestJS + Supertest), mock biller HTTP servers, hard cases, and coverage locally with Vitest.
   - Note the lack of local Docker/PG execution honestly in `docs/known-gaps.md`.

9. **Coverage scope (`vitest.config.ts`):**
   Expand coverage `include` from the original 4 services to cover all domain logic across `src/shared`, `src/accounts`, `src/wallets`, `src/ledger`, `src/topups`, and `src/modules/*`, enforcing `>= 70%` threshold.

10. **Keep `docs/design/*.puml` intact and consistent:**
    All 6 diagrams remain source of truth. Any minor naming clarification (e.g., `TOP_UP` vs `TOPUP` enum value in existing initial migration) is noted here: the existing initial migration uses `'TOP_UP'` and `PaymentStatus` uppercase enum values (`INITIATED`, `FUNDS_HELD`, etc.), matching the repository's existing tests and PostgreSQL schema constraints. We align our code with the existing migration and note that `06-er-diagram.puml` stays structurally identical.

11. **Do not push to remote:**
    All commits and the final `final` tag stay local as requested (unless instructed to push).

12. **Zero floating-point math anywhere:**
    All monetary values use `Money` value object wrapping `bigint` piasters. Percentage fee uses exact integer half-up rounding: `(amount * rateBps + 5000n) / 10000n`. Agent commission uses exact integer half-up rounding: `(fee * commissionBps + 5000n) / 10000n`.

13. **Reconciliation `Unknown` resolution and daily report endpoint:**
    Added `resolveFromReconciliation` on `PaymentOrchestrator` so `ReconciliationService` resolves `Unknown` payments from settlement files (`PAID` -> `Completed` after verifying amount match, `FAILED` -> `Failed -> Refunded`), and added `GET /reconciliation/daily` (plus OpenAPI update).

14. **Event-driven evolution with dual-mode `EventBusPort`:**
    Implemented `EventsModule` (`InProcessEventBus` default + `RedisStreamsEventBus` over RESP2 TCP when `REDIS_URL` is set) and `src/worker.ts` + `Dockerfile.worker` + `redis:7-alpine` in `docker-compose.yml`. Using `EVENT_BUS_ASYNC=true` on `app` and `EVENT_BUS_WORKER=true` on `worker` preserves synchronous unit tests without breaking any existing callers.

15. **Load test dual mode (Docker HTTP + in-process benchmark):**
    Created `test/load-test.mjs` supporting both `--url=http://localhost:3000` (for Docker Compose runs) and in-process `PaymentOrchestrator` + `ElectroCoAdapter` benchmarking when Docker/TCP sockets are unavailable in the sandbox.

16. **CI coverage enforcement & CD health-checked compose deploy:**
    Updated `.github/workflows/ci.yml` to run `npm run test:cov` (enforcing >= 70% domain coverage) and added a `deploy` job on `main` deploying via `docker compose up -d --build --wait` and verifying `/health`, `/openapi.json`, and mock biller health endpoints.
