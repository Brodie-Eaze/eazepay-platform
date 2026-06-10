# @eazepay/service-events

Real-time event bus — transactional publish, Redis fan-out, and
tenant-scoped SSE streams. ([ADR-0019](../../docs/adr/0019-real-time-event-bus.md))

## Responsibilities

- Persist every domain event to the `event_log` (append-only) inside
  the caller's Prisma transaction — invariant: no state change ships
  without its event, and no event without its state change
- Broadcast on Redis pub/sub (`eaze.events` channel) for low-latency
  fan-out to SSE subscribers
- Serve live event streams over SSE with two filter rules from one
  stream: partners see only their merchant's events, master sees all
- Catchup replay from `event_log` on reconnect (via `Last-Event-ID`)
  so a Redis blip never drops an event
- Reject PII in `payload` synchronously; carry free-text PII in
  `payloadPii` (envelope-encrypted, AAD-bound to the event uuid)

## Public API

- `EventsModule.forRoot({ prismaToken, redisToken, channel?, enabled? })`
  (`@Global`)
- `EventsService` — `publish(tx, input)` (must run inside a Prisma
  transaction), `listSince(afterId, scope, limit)`,
  `listForTarget(type, id, scope, limit)`
- `EventsSubscriber` — one Redis SUB connection per replica; SSE
  controllers register/unregister listeners against it
- Controllers: `EventStreamController` (`GET /events/stream`),
  `ApplicationStreamController` (`GET /applications/:id/stream`)
- Types: `EventKind`, `PublishInput`, `PublishedEvent`, `SafeJsonValue`;
  `PiiInEventPayloadError`, `assertSafePayload`

## Dependencies

- `@eazepay/service-user` (`PiiVaultService`), `@eazepay/service-auth`
  (SSE auth)
- `@eazepay/shared-types`, `@eazepay/shared-utils`
- External: Redis (ioredis — `pub` uses the shared client, `sub` uses a
  dedicated `.duplicate()` connection as pub/sub semantics require),
  Postgres (Prisma)

## How to run / test

```bash
nx test service-events         # vitest run --root services/events
nx typecheck service-events
```

## Notes

- **Feature-gated.** `forRoot` returns an inert module unless
  `enabled: true` (mirrors the billing pattern).
- **Publish-before-commit trade-off.** The Redis broadcast fires
  best-effort before the DB transaction commits; on rollback a
  subscriber may see a phantom event and reconciles via `event_log` on
  reconnect (the row won't exist). Documented in ADR-0019.
- Redis publish is fire-and-forget — an outage warns and never fails
  the calling transaction; subscribers catch up via replay.
- `EventKind` must stay in lockstep with the Prisma `EventKind` enum in
  `apps/api/prisma/schema.prisma`.
- One SUB connection per replica, not per client; listener fan-out is
  O(N) per event — fine to a few thousand connections, scale
  horizontally with replicas. Filter (admin vs partner) lives in the
  controller's listener, not the subscriber.
- `listSince` caps at 500 rows to bound reconnect recovery time.
