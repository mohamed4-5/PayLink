# Change request: ElectroCo API v2

## What ElectroCo changed (brief section 2.4)

| | v1 | v2 |
|---|---|---|
| Field names | `reference`, `meter_number`, `amount`, `amount_due`, `status: PAID/FAILED`, `electro_ref` | `paymentRef`, `meterId`, `amountPiasters`, `dueAmountPiasters`, `result: SUCCESS/DECLINED`, `transactionId`, `reasonCode` |
| Amounts | Pounds as decimal strings (`"350.00"`) | Integer piasters (`35000`) |
| Security | None | Every request signed: `X-Electro-Timestamp` and `X-Electro-Signature = hex(HMAC-SHA256(secret, timestamp.METHOD.path.body))` |
| Paths | `/v1/bills?meter_number=`, `/v1/payments`, `/v1/payments/:ref` | `/v2/bills/:meterId`, `/v2/payments`, `/v2/payments/:paymentRef` |

## Files changed

The change is one commit: `feat(biller-integration): ElectroCo API v2 change request`.
Reproduce the list with:

```bash
C=$(git log --format=%h --grep="ElectroCo API v2 change request")
git show --stat $C
git diff --name-only $C~1 $C | grep -v '^src/modules/biller-integration/' | wc -l   # prints 0
```

| File | Change |
|---|---|
| `src/modules/biller-integration/adapters/electroco-v2.adapter.ts` | **New.** Maps PayLink's piasters and references to the v2 fields, signs every request, maps `SUCCESS` / `DECLINED` / `UNKNOWN_REF` and HTTP 401/5xx to PAID / FAILED / UNKNOWN |
| `src/modules/biller-integration/adapters/electroco-v2.adapter.spec.ts` | **New.** Tests field names, piasters, signature, error mapping |
| `src/modules/biller-integration/biller-adapter.factory.ts` | ElectroCo entry chooses `ElectroCoV2Adapter` or `ElectroCoV1Adapter` from configuration (+6 / -2 lines) |
| `src/modules/biller-integration/biller-integration.config.ts` | Reads `ELECTROCO_API_VERSION` (`v1` or `v2`) and `ELECTROCO_V2_SECRET` (+8 lines) |

`git show --stat`: 4 files changed, 217 insertions(+), 2 deletions(-). **Files outside
`src/modules/biller-integration`: 0.** Payment Processing, Wallet, Fees, Fraud, Notifications,
Reconciliation and the database schema are unchanged.

## Why nothing else had to change

- The payment orchestrator only sees `BillerGatewayPort` (`pay`, `inquire`, `queryStatus`) with
  amounts in piasters and statuses PAID / FAILED / UNKNOWN. Field names, units and signing are adapter details.
- Which adapter serves a biller is decided in one place, the factory (Factory pattern).
- The v1 adapter stays, so switching back is a configuration change (`ELECTROCO_API_VERSION=v1`),
  which also works as a rollback if ElectroCo's v2 has problems.

## How it is verified

- Unit tests: `electroco-v2.adapter.spec.ts` (signature checked against an independent HMAC computation).
- Integration: the e2e suites run with `ELECTROCO_API_VERSION=v2` against the mock server, which
  **rejects unsigned or wrongly signed requests with 401**; hard cases 1, 2, 4 and 5 pay ElectroCo through v2.
- The default in `docker-compose.yml` is `v2`; the demo pays an ElectroCo bill through v2.

(The mock server's v2 endpoints are in `mock-billers/server.mjs`. The mock plays ElectroCo, so it is not part of PayLink.)
