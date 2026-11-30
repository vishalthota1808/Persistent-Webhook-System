# Webhook Delivery Service

A self-hosted webhook delivery service. Producers publish events; the service
fans them out to every active endpoint with retries, crash recovery, and
HMAC-signed deliveries.

- Postgres-backed queue using `FOR UPDATE SKIP LOCKED`
- Leases and a reaper for crash recovery
- Exponential backoff with jitter, capped by `MAX_ATTEMPTS`
- Idempotent ingest via `idempotency_key`
- HMAC-SHA256 signatures (`webhook-id`, `webhook-timestamp`, `webhook-signature`)

Built as a learning project; see [Limitations](#limitations).

## Quickstart

Requirements: Docker + Docker Compose, and Node 20+ for the demo receiver.

```sh
cp .env.example .env
docker compose up --build
```

In a second terminal, start the demo receiver on the host:

```sh
npm install
npx tsx receiver/server.js
```

Create an endpoint, publish an event, and check the delivery:

```sh
curl -s localhost:3000/health
# {"status":"ok","db":"up"}

curl -s -X POST localhost:3000/endpoints \
  -H 'Content-Type: application/json' \
  -d '{"url":"http://host.docker.internal:4000/webhook"}'
# {"message":"created","id":"1","secret":"whsec_..."}

curl -s -X POST localhost:3000/events \
  -H 'Content-Type: application/json' \
  -d '{"type":"user.created","data":{"user_id":42}}'
# {"event_id":"1","deliveries_created":1}

curl -s localhost:3000/deliveries
```

The receiver prints the signed request, and the delivery moves to `delivered`.
`host.docker.internal` is how the containerized worker reaches the receiver on
your host; the worker service configures `extra_hosts` for Linux.

On a fresh database this creates one delivery. If you already have active
endpoints in the `pgdata` volume, the event fans out to all of them; run
`docker compose down -v` before the Quickstart for a clean demo.

## How it works

```
producer ──POST /events──▶ API ──▶ Postgres (events, deliveries)
                                     │
                              workers claim (FOR UPDATE SKIP LOCKED)
                                     │
                              sign + POST ──▶ endpoint
                                     │
                              mark delivered / retry
reaper ── expired leases ──▶ requeue or fail
```

`POST /events` inserts the event and one delivery per active endpoint in a
single transaction. Workers claim pending deliveries, sign the payload, POST it,
and record the attempt. A reaper runs in every worker process and recovers
deliveries whose lease expired.

| Status | Meaning |
| --- | --- |
| `pending` | Waiting until `next_attempt_at` |
| `in_flight` | Claimed by a worker; lease held until `locked_until` |
| `delivered` | Receiver returned 2xx |
| `failed` | `MAX_ATTEMPTS` reached; requeue with `POST /deliveries/:id/retry` |

See [CONTEXT.md](CONTEXT.md) for the detailed design and gotchas.

## Delivery guarantees

- **At-least-once, unordered.** A worker can crash after the receiver processes
  a delivery but before it is marked delivered, so the same event may arrive
  twice. Receivers should dedupe on `webhook-id`.
- **Idempotent ingest.** `idempotency_key` is unique; `ON CONFLICT DO NOTHING`
  and the delivery fan-out run in one transaction. A replay returns the existing
  event with `deliveries_created: 0`.
- **Retries with jitter.** Full-jitter exponential backoff:
  `floor(rand() * min(capMs, baseMs * 2^(attempt-1)))`, bounded by
  `MAX_ATTEMPTS`.
- **Leases and recovery.** A claim sets `locked_until`. The reaper requeues
  expired deliveries (or fails them at `MAX_ATTEMPTS`) and closes the open
  attempt as `lease expired`.
- **Fencing.** Terminal updates require
  `status = 'in_flight' AND attempt_count = $N`. A stale worker whose lease was
  reaped cannot overwrite a newer claim.
- **Signing.** HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>`, sent
  as `webhook-signature: v1,<base64>`. The timestamp is fresh for every attempt.
  The included receiver rejects timestamps older than five minutes and compares
  signatures with `timingSafeEqual`.

## API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Database ping |
| `POST` | `/endpoints` | Create an endpoint; returns its `whsec_` secret |
| `POST` | `/events` | Publish an event and fan out to active endpoints |
| `GET` | `/events` | List events, optionally filtered by `type` |
| `GET` | `/events/:id` | Fetch an event with its deliveries |
| `GET` | `/deliveries` | List deliveries, filtered by `status`, `endpoint_id`, `event_id` |
| `GET` | `/deliveries/:id` | Fetch a delivery with its attempts |
| `POST` | `/deliveries/:id/retry` | Requeue a `failed` delivery |
| `POST` | `/echo` | Demo receiver |

```sh
POST /events
{"type":"user.created","data":{"user_id":42},"idempotency_key":"optional"}

201 {"event_id":"1","deliveries_created":1}
```

`idempotency_key` is optional; if omitted, a UUID is generated. Errors are
`400` for validation or invalid JSON, `404` for missing resources or unknown
routes, `409` for a retry on a non-failed delivery, and `500` for unexpected
failures.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DB_USER` / `DB_PASSWORD` / `DB_NAME` | `webhooks` / `devpassword123` / `webhooks_dev` | Postgres credentials |
| `DB_HOST` / `DB_PORT` | `localhost` / `5433` | Postgres address |
| `PORT` | `3000` | API port |
| `LEASE_SECONDS` | `60` | Delivery lease duration |
| `REQUEST_TIMEOUT_MS` | `10000` | Outbound request timeout |
| `POLL_INTERVAL_MS` | `1000` | Worker idle sleep |
| `RETRY_BASE_MS` / `RETRY_CAP_MS` | `100` / `2000` | Backoff base and cap |
| `MAX_ATTEMPTS` | `8` | Attempts before a delivery is `failed` |
| `REAPER_INTERVAL_MS` | `10000` | Reaper scan interval |

Numeric values are validated at import; a missing or non-positive value throws.

## Testing

Requires the Postgres service from the Quickstart (`.env` present), a
`webhooks_test` database, and port 4000 free.

```sh
docker compose up -d postgres
docker compose exec postgres sh -c 'createdb -U "$POSTGRES_USER" webhooks_test'
npm test
```

13 test files and 65 tests cover the API, worker, retry math, max attempts,
reaper, crash recovery (`SIGKILL`), concurrency (1,000 deliveries across three
workers), and signing. Tests truncate tables between runs, so use a dedicated
database.

## Benchmark

```sh
cp .env.bench.example .env.bench
npm run bench -- --n=2000
```

The harness creates `webhooks_bench`, runs the migrations, starts a local
receiver and detached workers, and fails if any delivery is missing, duplicated,
or left pending/in-flight/failed. Results are written to
[`bench/results.md`](bench/results.md). On a local receiver: ~31 → ~90
deliveries/s from 1 → 5 workers. Single machine, no network latency; not a
production claim.

## Limitations

- No authentication on the HTTP API. Anyone who can reach it can create
  endpoints and publish events.
- Receiver-side idempotency is not implemented; consumers should dedupe on
  `webhook-id`.
- No ordering guarantee.
- The reaper has no abort signal, and there are no graceful shutdown handlers.
- `webhooks_test` is not created automatically.
- No production receiver in the repo; signature verification lives in
  `tests/test_receiver.ts`.

## Layout

```
src/
  app.ts            routes, validation, error handling
  server.ts         API entry point
  worker.ts         claim, deliver, retry, worker loop
  reaper.ts         expired-lease recovery
  signing.ts        HMAC-SHA256 signing
  config/           env validation
  db/               pool and migration runner
  schemas/          Zod schemas and validation middleware
tests/              13 files, 65 tests
migrations/         SQL migrations, applied in filename order
scripts/bench.ts    benchmark harness
bench/              benchmark output and seed
receiver/server.js  host-side demo receiver
CONTEXT.md          detailed design notes and gotchas
```

## License

ISC
