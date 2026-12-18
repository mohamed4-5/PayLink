# PayLink

Bill-payment and wallet backend (NestJS + TypeScript, PostgreSQL). Customers and agents pay electricity,
water, mobile and internet bills from a wallet; billers are mocked (ElectroCo REST/JSON v2, AquaCo SOAP XML,
TopUpNet async callbacks, NetCo daily batch).

## Run it (two commands)

```bash
git clone https://github.com/mohamed4-5/PayLink.git && cd PayLink
docker compose up --build
```

Then open:

| What | URL |
|---|---|
| API health | http://localhost:3000/health |
| API documentation (Swagger UI) | http://localhost:3000/docs (OpenAPI file: `docs/openapi.yaml`) |
| Mock billers control panel (JSON) | http://localhost:4010/__control |

The stack: `db` (PostgreSQL 16), `migrate` (runs migrations, then exits), `app` (API, port 3000),
`notifications-worker`, `reconciliation-worker`, `mock-billers` (port 4010).
A first admin is created from `ADMIN_PHONE` / `ADMIN_PASSWORD` (development defaults `+201000000001` /
`Admin-Pass-2026`; override them in a `.env` file, which is git-ignored).

Try a full payment flow against the running stack: `node scripts/smoke.mjs`

## Try it by hand

```bash
# register (returns access_token) and top up 1,000 EGP by simulated card
TOKEN=$(curl -s localhost:3000/auth/register -H 'content-type: application/json' \
  -d '{"name":"Sara","phone":"+201012345678","password":"Sara-Pass-2026"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).access_token')
curl -s localhost:3000/topups -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"method":"CARD","amountPiasters":"100000","cardNumber":"4111111111111111"}'

# bill inquiry: 350.00 + 2.50 fee = 352.50
curl -s localhost:3000/bills/inquiry -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"billerCode":"ELECTRO_CO","serviceCode":"ELEC_BILL","billFields":{"meterNumber":"12345678"}}'

# pay (repeat with the same Idempotency-Key: same result, no second charge)
curl -s localhost:3000/payments -H "authorization: Bearer $TOKEN" -H 'idempotency-key: my-first-payment' \
  -H 'content-type: application/json' \
  -d '{"billerCode":"ELECTRO_CO","serviceCode":"ELEC_BILL","amountPiasters":"35000","billFields":{"meterNumber":"12345678"}}'

# make AquaCo refuse the next payment (shows a failed payment being refunded)
curl -s -X POST localhost:4010/__control/aquaco -H 'content-type: application/json' -d '{"mode":"fail","failCode":"57"}'
```

All amounts are integer **piasters** sent as strings (`"35000"` = 350.00 EGP); `amountEgp: "350.00"` is also accepted.

## Develop and test without Docker

Needs Node 22 and a PostgreSQL 16 database.

```bash
npm ci
export DATABASE_URL=postgresql://paylink:paylink_pass@localhost:5432/paylink_db
export JWT_SECRET=a-local-secret-of-at-least-32-characters
npm run db:migrate
npm test               # unit tests
npm run test:cov       # unit tests + coverage (fails under 70% on domain logic)
npm run test:e2e       # API + PostgreSQL + mock billers, including the 8 hard cases
npm run start:dev      # API on :3000 (start node mock-billers/server.mjs for the billers)
WORKER=notifications node dist/workers/main.js    # after npm run build
WORKER=reconciliation node dist/workers/main.js
```

## Where things are

| Path | What |
|---|---|
| `src/modules/payment-processing` | Payment life cycle (State), orchestrator, ports (hexagonal core) |
| `src/infrastructure/postgres` | PostgreSQL adapters for the ports |
| `src/modules/biller-integration` | One adapter per biller (Adapter), factory, gateway, callbacks |
| `src/modules/fees`, `src/modules/fraud` | Fee strategies (Strategy), fraud rules (Chain of Responsibility) |
| `src/modules/notifications`, `src/modules/reconciliation`, `src/workers` | Event-driven workers (Observer, outbox) |
| `src/modules/payments-api`, `src/modules/admin` | Public, support, admin and reconciliation HTTP API |
| `src/accounts`, `src/wallets`, `src/ledger`, `src/topups` | Accounts, wallets, double-entry ledger, top-ups |
| `migrations/` | Database schema (16 tables) and seed data |
| `mock-billers/` | Mock billers and SMS/push providers |
| `docs/` | Requirements, design diagrams, ADRs, patterns, change request, quality analysis, deployment comparison, report, prompt log |
| `scripts/` | Smoke test, load test, deploy, rollback, health check |

## Pipeline and deployment

`.github/workflows/ci.yml`: on every push it installs, lints, builds, runs unit tests with coverage
(summary in the run page, report as an artifact), runs migrations and the e2e/hard-case tests on PostgreSQL,
and builds both Docker images. On `main` the `deploy-local` job runs on a self-hosted runner
(label `paylink-local`) and executes `scripts/deploy.sh`: build images tagged with the commit,
`docker compose up -d`, health check, smoke test.

**Rollback:** if the health check or smoke test fails, `deploy.sh` restarts the containers on the last good
image tag automatically. By hand: `scripts/rollback.sh <tag>` (default: last good tag in
`~/.paylink-deploy/last-good-tag`). Migrations are additive and are not reverted automatically.
