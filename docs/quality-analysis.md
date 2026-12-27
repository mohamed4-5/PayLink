# Quality analysis: performance, availability, modifiability

Architecture: hexagonal modular monolith API + two worker services + PostgreSQL (ADR 0001, 0002).

## Performance (NFR2: 100 payments/second for 1 minute)

**Measured** with `scripts/load-test.mjs` (RATE=100, DURATION=60, 100 funded accounts, ElectroCo mock
answering immediately), on a 2-vCPU machine running the API, PostgreSQL, both workers, the mock billers and
the load generator together:

| Metric | Result |
|---|---|
| Payments sent / completed | 6,000 / 6,000 (0 errors, 0 rejected) |
| Throughput | 85.5 completed payments/s (target 100) |
| Latency p50 / p95 / p99 | 7.1 s / 10.6 s / 10.7 s (requests queue because the CPU is saturated) |
| Correctness after the run | 0 negative balances, 0 payments with two charges, 0 unbalanced ledger groups |

Reading: the target was not reached **on this machine** because every process shares 2 CPUs (load average 6).
Re-run on the team laptop with `docker compose up` and `RATE=100 DURATION=60 node scripts/load-test.mjs`
and put that number in the final report.

Design choices for throughput:
- Per payment: 3 short transactions (hold, sent, result). The biller call happens **outside** any
  transaction, so a slow biller never holds a database lock.
- Locks are per customer (advisory lock + row lock on the customer wallet only). A profiling run showed the
  ledger also row-locked the shared platform-revenue and biller-payable wallets on every capture,
  serialising all payments; this was removed (system wallets are never balance-checked).
- Stateless API: scale horizontally with more `app` containers; PostgreSQL connection pool is 20 per process.
- Remaining limits: a single PostgreSQL instance; the daily-limit query scans today's payments of the account
  (index `idx_payments_customer_created`).

## Availability (NFR3, NFR10)

- **One biller down does not stop others** (test "Resilience" in `test/features.e2e-spec.ts`): each call has its
  own 10 s timeout and its own adapter; a down biller produces Unknown payments with money held, never errors
  for other billers.
- **No lost money on crash**: payment state and retry counters are in the database. The recovery job (in the
  reconciliation worker) resends stuck FundsHeld payments with the same reference and queries stuck
  SentToBiller/Unknown payments after 1, 5 and 15 minutes. Billers treat the reference as an idempotency key.
- **Notifications and reconciliation are isolated**: they run in their own containers and read from the outbox;
  if they stop, events wait and are processed after restart.
- **Single points of failure**: PostgreSQL (mitigation in production: managed database with a standby, backups)
  and the single local host. `restart: unless-stopped` restarts crashed containers; Docker health checks mark the
  API unhealthy when the database is unreachable.
- **Deploy**: health check after every deploy; automatic rollback to the last good image tag (`scripts/rollback.sh`).

## Modifiability (NFR4)

| Change | Files touched |
|---|---|
| ElectroCo API v2 (change request) | 4 files, all in `src/modules/biller-integration` (see `docs/change-request-electroco-v2.md`) |
| New biller (hard case 8) | 1 new adapter + 1 line in the adapter factory + catalog rows through the admin API |
| New fee type | 1 new `FeeStrategy` class + 1 case in `createFeeStrategy`; values in `system_configs` |
| New fraud rule | 1 new `FraudRule` subclass + 1 line in `buildFraudChain` |
| New notification channel | 1 new `NotificationChannel` + register it in `channelsFromEnv` |
| Changing a fee, limit or promotion | No code: `PUT /admin/config/{key}` (validated and audited) |

Business rules are data (`system_configs`), not constants, so the most frequent changes need no deploy.
