# Change Request: ElectroCo API v2 Migration

**Requirement:** ElectroCo migrates from v1 to v2 with:
1. Renamed endpoints and JSON fields (`/v2/bills/query`, `/v2/bills/pay`, `/v2/bills/tx/:ref`; fields `meter_id`, `clientTxId`, `amount_piasters`, `due_piasters`, `provider_tx_id`, `outcome`, `code`, `detail`).
2. Monetary amounts transmitted strictly in integer **piasters** (no EGP pounds conversion).
3. Every request signed with **HMAC-SHA256** (`x-electroco-timestamp`, `x-electroco-signature`, `x-electroco-version: v2`) using the shared `signingSecret` from `ConfigService` (`billers_registry.ELECTROCO.signingSecret`).

## Architectural Isolation Proof (`git diff --stat`)

Only the ElectroCo adapter, its config defaults, its mock server, and its tests changed. Zero changes were made to `payment-processing`, `wallets`, `ledger`, `fees`, `fraud`, `biller-catalog`, `notifications`, `reconciliation`, `accounts`, or `admin`.

```text
 mocks/electroco/server.mjs                         |  93 ++++++++------
 .../adapters/electroco-v2.spec.ts                  | 133 +++++++++++++++++++++
 .../adapters/electroco.adapter.ts                  | 123 ++++++++++++-------
 .../biller-integration/biller-integration.spec.ts  |  25 ++--
 src/shared/config.service.ts                       |   4 +-
 5 files changed, 292 insertions(+), 86 deletions(-)
```

## Verification

- `npm run lint` — 0 warnings, 0 errors
- `npm run build` — passed
- `npm test` — 21 test files, 104 tests passed (including `electroco-v2.spec.ts` covering HMAC-SHA256 signing, integer piaster payloads, rejection of float pounds strings, missing secret failure, and FAILED/UNKNOWN mapping)
