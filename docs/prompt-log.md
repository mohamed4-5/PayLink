# Prompt log

Format from brief section 5. Phase 1 entries are in the Phase 1 report; the entries below are Phase 2.

> **Team action:** fill the Author column with who ran or reviewed each entry, and add your own Phase 2
> entries (for example the prompt behind commit `dc0e1cf`). Every verdict below describes something that
> actually happened while the Phase 2 code was produced; keep them honest.

Tool for all entries below: **Claude (Anthropic), model Claude Opus 5.5**.

## Summary in numbers (Phase 2)

| | Count |
|---|---|
| Entries | 12 |
| Accepted as is (entries 1, 10) | 2 |
| Accepted after fixes or with a documented risk (2, 3, 6, 7, 8, 9, 12) | 7 |
| Rejected (4, 5, 11) | 3 |
| AI output rejected or fixed, with the reason (2, 3, 4, 5, 7, 8, 11; brief asks for at least 5) | 7 |

## Entries

| # | Date | Author | Stage | Tool and model | Prompt | Summary of answer | Verdict (accepted, fixed, rejected) and why |
|---|---|---|---|---|---|---|---|
| 1 | 2026-12-18 | _(name)_ | Planning | Claude Opus 5.5 | "Here is the student brief (PDF), the requirements pack and our repository (zip). Finish all the work that you can finish and tell me what to do from the work you can't do." | Gap analysis: payment core existed only with in-memory ports; missing PostgreSQL adapters, biller adapters, fees, fraud, notifications, reconciliation, admin/support API, Phase 2 docs and pipeline | **Accepted.** Matches our own list of missing items in section 4 of the brief |
| 2 | 2026-12-18 | _(name)_ | Code: fees (TDD) | Claude Opus 5.5 | Structured prompt in docs/patterns.md section 1 (role, brief 2.6 rules, bigint piasters, config-driven, tests first) | 11 failing tests, then Strategy classes, a "PromotionFeeDecorator" and a factory | **Fixed.** The "decorator" did not wrap a strategy, so the name was wrong; rounding was duplicated for fee and commission and moved to `basisPointsOf` |
| 3 | 2026-12-18 | _(name)_ | Tests: fraud (TDD) | Claude Opus 5.5 | Structured prompt in docs/patterns.md section 2 | 10 tests and a Chain of Responsibility | **Fixed.** One test expected a 10,000 EGP payment to pass for a *basic* account, which breaks the 5,000 EGP daily limit; the test was wrong, not the code. Messages hard-coded limits that are configurable; now derived from config |
| 4 | 2026-12-18 | _(name)_ | Review of Phase 1 AI code | Claude Opus 5.5 | "Review the existing payment controller before wiring it to PostgreSQL" | Found that `POST /payments` read `customerAccountId` from the body with no authentication | **Rejected** the earlier AI code: anyone could pay from any wallet. Replaced by `PaymentsApiController` (customer from JWT, agents name the customer). Test "takes the customer from the token" |
| 5 | 2026-12-18 | _(name)_ | Review of Phase 1 AI code | Claude Opus 5.5 | same session | The biller callback endpoint accepted any caller | **Rejected / fixed.** Anyone could mark a payment paid. Shared callback token added, compared in constant time; test expects 401 without it |
| 6 | 2026-12-18 | _(name)_ | Code: PostgreSQL adapters | Claude Opus 5.5 | "Implement every port in ports.ts on PostgreSQL; lock account before reference; all wallet operations idempotent per payment" | Advisory-lock transaction port, payment repository, wallet port over LedgerService, idempotency, audit | **Accepted after tests.** Hard-case tests then found entry 7 |
| 7 | 2026-12-18 | _(name)_ | Tests: hard cases | Claude Opus 5.5 | "One automated test per hard case in section 2.7 against PostgreSQL and the mock billers" | 9 tests; case 3 failed | **Fixed.** State-history rows written in one transaction share a timestamp, so their order was random (INITIATED after FUNDS_HELD). Added a `seq` column. The test was right, the repository was wrong |
| 8 | 2026-12-18 | _(name)_ | Performance | Claude Opus 5.5 | "Measure NFR2: 100 payments/s for 60 s" | Load-test script; 85/s on a 2-vCPU sandbox | **Fixed + reported honestly.** The Phase 1 ledger row-locked the shared platform-revenue and biller-payable wallets on every capture (serialising all payments); now only customer wallets are locked. Target still not met on that machine; to be re-measured on the team laptop |
| 9 | 2026-12-18 | _(name)_ | Architecture | Claude Opus 5.5 | "Evolve Notifications and Reconciliation through a broker or event bus, running in docker compose; compare options in an ADR" | Transactional outbox in PostgreSQL + two worker containers (ADR 0002) instead of RabbitMQ | **Accepted with a known risk.** No extra infrastructure and no lost events, but the orchestrator publishes after commit, so a crash in between can lose one notification. Documented in ADR 0002 |
| 10 | 2026-12-18 | _(name)_ | Change request | Claude Opus 5.5 | "Apply ElectroCo API v2 (new fields, piasters, signed requests) changing only the integration module; make it a separate commit" | New v2 adapter + factory/config switch; 4 files, 0 outside the module | **Accepted.** Verified with `git diff --name-only` and the e2e suite against a mock that rejects bad signatures |
| 11 | 2026-12-18 | _(name)_ | Documentation | Claude Opus 5.5 | "Write the pattern notes with problem, code before, prompt and answer, critique and final code" | Draft notes; several critique bullets described AI mistakes that had **not** happened (for example "the first envelope was not escaped") | **Rejected.** Invented critiques would be false evidence. Replaced with only the problems that really occurred (entries 2-8) |
| 12 | 2026-12-18 | _(name)_ | Tooling | Claude Opus 5.5 | "Format and lint the code" | Ran Prettier on `src/**` | **Accepted with a note.** It also reformatted untouched Phase 1 files (whitespace only), which makes `git blame` noisier |
