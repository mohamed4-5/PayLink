# ADR 0002: How modules communicate: direct calls for money, events through a transactional outbox for the rest

- Status: Accepted
- Date: 2026-12-18

## Context

The brief asks us to evolve Notifications and Reconciliation to an event-driven or service-based
style through a message broker or event bus. Hard case 5 requires that an SMS outage never blocks or
fails a payment. Reconciliation is a nightly batch that can take minutes and must not compete with
payments for API resources. Events must not be lost when a worker is down, and a payment event must
never be published for a payment that was rolled back.

## Options

| Option | For | Against |
|---|---|---|
| A. In-process events (Nest event emitter) | No infrastructure | Lost on crash; notification and reconciliation work runs inside the API process |
| B. RabbitMQ (or Redis Streams) broker with separate consumers | Standard broker, push delivery, independent scaling | Another stateful service to run, secure and back up; publishing to the broker is not part of the database transaction, so the "dual write" problem needs an outbox anyway |
| C. Transactional outbox table in PostgreSQL, polled by worker services with `FOR UPDATE SKIP LOCKED` | Events are written with the same database the business data uses (exactly the rows that committed); no new infrastructure; several worker replicas can run safely; retry with backoff and a FAILED state are built in | Polling adds up to `WORKER_POLL_MS` (1 s) latency; PostgreSQL carries the queue load; not as high-throughput as a dedicated broker |

## Decision

- Money movements between modules (wallet hold/capture/release, fees, fraud) stay **synchronous calls
  through ports inside one database transaction**. They must succeed or fail together.
- Notifications and Reconciliation communicate **only through events**, using option C:
  - the API publishes `payment.completed`, `payment.failed`, `payment.unknown` (topic `notifications`) and
    `settlement.received` (topic `reconciliation`) into `outbox_events`
    (`src/modules/events/outbox.service.ts`);
  - `notifications-worker` and `reconciliation-worker` are separate containers in `docker-compose.yml`
    running `dist/workers/main.js` with `WORKER=notifications|reconciliation`;
  - each worker claims events with `SELECT ... FOR UPDATE SKIP LOCKED`, handles them, and marks them
    PROCESSED; a failing event is retried with backoff and marked FAILED after 5 attempts.
- The outbox is behind `OutboxService`, so it can be replaced by a RabbitMQ relay later
  (an outbox relay that publishes rows to an exchange) without touching publishers or handlers.

## Consequences

- An SMS provider outage only affects the notifications worker; payments complete (hard case 5 test).
- Settlement files are processed even if the reconciliation worker was down when they were uploaded.
- Known gap: the orchestrator publishes the notification event right after the payment transaction
  commits, not inside it. A crash in that gap loses one notification (never money). Moving the publish
  into the same transaction is the next step.
- The recovery job (Unknown re-queries after 1, 5 and 15 minutes; stuck FundsHeld and SentToBiller)
  runs in the reconciliation worker, so retry timing does not depend on API traffic.
