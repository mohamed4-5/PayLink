# PayLink

Egyptian fintech bill-payment and double-entry wallet backend (NestJS + TypeScript + PostgreSQL).

## Run the System (2 Commands)

Prerequisites: Docker and Docker Compose.

```bash
git clone <repository-url> && cd PayLink
docker compose up -d --build
```

This starts PostgreSQL (`5432`), runs database migrations and initial seed data automatically, starts the three mock billers (`electroco` v2 on `4001`, `aquaco` on `4002`, `topupnet` on `4003`), and boots the PayLink API on `http://localhost:3000`.

Useful endpoints once running:
- Health check: `GET http://localhost:3000/health`
- Interactive API docs: `GET http://localhost:3000/docs`
- OpenAPI 3.1 JSON: `GET http://localhost:3000/openapi.json`

## Run Tests and Coverage

```bash
npm ci
npm run test:cov
```

Other checks:
- Lint: `npm run lint`
- Build: `npm run build`
- 8 Hard-Case suite: `npx vitest run test/hard-cases.spec.ts`
- E2E tests (requires PostgreSQL `DATABASE_URL` and `JWT_SECRET` >= 32 chars): `npm run test:e2e`

## CI/CD and Rollback

Every push and pull request runs `.github/workflows/ci.yml`:
1. `npm run lint` -> `npm run build` -> `npm run test:cov` (enforces >= 70% domain coverage).
2. `npm run db:migrate` -> `npm run test:e2e` against PostgreSQL 16.
3. On `main`, the `deploy` job builds `paylink:<git-sha>`, starts the stack via `docker compose up -d --build --wait`, and verifies `/health`, `/openapi.json`, and all three mock biller `/health` endpoints.

### Rollback Procedure

To roll back to a previously deployed image tag (`<previous-sha>`):

```bash
IMAGE_TAG=<previous-sha> docker compose up -d --no-build app
curl -fsS http://localhost:3000/health
```

Because `migrations/` are additive and backward-compatible across patch releases, redeploying the previous `paylink:<previous-sha>` tag restores the prior API container immediately and validates readiness via `/health`.

## Documentation

- Architecture Decision Records: [docs/adr/](docs/adr/)
- Design Diagrams (PlantUML): [docs/design/](docs/design/)
- Design Patterns Catalogue: [docs/patterns.md](docs/patterns.md)
- ElectroCo v2 Change Request Proof: [docs/change-request-electroco-v2.md](docs/change-request-electroco-v2.md)
- Known Gaps: [docs/known-gaps.md](docs/known-gaps.md)
- Quality Analysis: [docs/quality-analysis.md](docs/quality-analysis.md)
- Deployment Comparison: [docs/deployment-comparison.md](docs/deployment-comparison.md)
- Demo Script: [docs/demo-script.md](docs/demo-script.md)
- Prompt Log: [docs/prompt-log.md](docs/prompt-log.md)
- Final Report: [docs/final-report.md](docs/final-report.md)
