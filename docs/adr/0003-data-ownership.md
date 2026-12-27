# ADR 0003: Who owns which data

- Status: Accepted
- Date: 2026-12-18

## Context

All modules share one PostgreSQL database (ADR 0001). Without rules, any module could update any
table, and the ledger could be changed without a matching payment state. The brief requires that a
balance is the sum of ledger entries and is never overwritten.

## Options

| Option | For | Against |
|---|---|---|
| A. Shared tables, any module reads and writes | Fast to write | Invariants enforced nowhere; hard to split later |
| B. Database per module (separate schemas or databases) | Strong isolation, ready for services | Money transaction spans modules (payment + ledger) so would need a saga; more migrations and connections |
| C. One database, single writer per table, enforced in code and partly in the database; other modules read through ports or read-only queries | Keeps one ACID transaction for money; clear ownership; database triggers guard the most critical rules | Ownership in code needs review discipline |

## Decision

Option C. Ownership (single writer):

| Module | Tables it writes |
|---|---|
| Accounts and Wallet (`src/accounts`, `src/wallets`, `src/ledger`) | accounts, wallets, ledger_entries |
| Biller Catalog | billers, biller_services |
| Payment Processing (through its ports) | payments, payment_state_changes, idempotency_keys |
| Fees and Commissions, Fraud Checks, Admin | system_configs (rules), accounts.blocked_until (fraud block) |
| Notifications worker | notifications |
| Reconciliation | settlement_files, settlement_file_rows, reconciliation_differences |
| Support (refunds) | refund_requests (ledger rows go through LedgerService) |
| Everyone (append only) | audit_logs, outbox_events |

Database guards (migration 1): `ledger_entries` and `audit_logs` are append-only (update/delete raise an
error); every ledger group must sum to zero at commit (deferred constraint trigger); USER wallets must belong
to customers or agents. Balances are never stored: they are computed from `ledger_entries`.

## Consequences

- Only `LedgerService` inserts ledger rows (used by PgWalletPort, top-ups and refunds), so the
  "balance never negative" check is in one place, under a row lock on the customer wallet.
- Reports (daily totals, support search) read across tables with read-only queries; they never write.
- If a module becomes a service later, its tables move with it, because nobody else writes them.
