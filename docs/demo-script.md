# Demo video script (8 minutes)

Record the screen with a terminal, a browser on http://localhost:3000/docs and the GitHub Actions page.

| Time | Show | Say |
|---|---|---|
| 0:00-0:40 | README, `docker compose ps` (6 services) | Architecture: API, two workers, PostgreSQL, mock billers; hexagonal core; outbox events |
| 0:40-3:00 | **Pay a bill through a mock biller.** Register, top up, `POST /bills/inquiry` (350.00 + 2.50 = 352.50), `POST /payments` with an Idempotency-Key, repeat the same request (replayed, no second charge), `GET /wallets/me`, `GET /payments/{reference}` (state history) | Fee from configuration, money held then captured, ledger-based balance, idempotency (hard case 1) |
| 3:00-4:30 | **A failed payment being refunded.** `POST localhost:4010/__control/aquaco {"mode":"fail","failCode":"57"}`, pay AquaCo, show `REFUNDED` with "Water account is closed", wallet back to the same balance, `GET /support/payments/{ref}` as admin (ledger HOLD + RELEASE, SMS sent) | Failed -> Refunded, hold released, SMS with clear reason (hard case 3) |
| 4:30-5:30 | Optional: TopUpNet `202 Unknown`, then the callback completes it; ElectroCo `mode=timeout` gives Unknown with money held | Async callbacks and duplicates (hard cases 2 and 6) |
| 5:30-7:30 | **Pipeline deploying.** Push a small commit to `main`; GitHub Actions: lint, build, unit tests + coverage summary, e2e/hard cases, image build, then `deploy-local` on the self-hosted runner: deploy, health check, smoke test; `docker compose ps` shows the new tag | CI/CD, local deployment, health check; mention `scripts/rollback.sh` |
| 7:30-8:00 | `docs/change-request-electroco-v2.md` | ElectroCo v2 changed 4 files, all in Biller Integration |

Shortcut for the payment part: `node scripts/smoke.mjs` runs the whole flow and prints PASS lines.
