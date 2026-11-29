# WebhookProject — Context Brief

## What it is
A self-hosted webhook delivery service (like a mini Svix/Hookdeck). Producers POST events; the service fans each event out to every active endpoint as an HTTP POST, with retries, leases, and a crash-recovery reaper. Written as a learning/portfolio project, so comments in the code are verbose and explanatory.

## Stack
- TypeScript, ESM (`"type": "module"`, `module: nodenext`), Node 26
- Express 5, `pg` (raw SQL, no ORM), Zod for validation, dotenv
- PostgreSQL 16 via Docker Compose, exposed on **port 5433**
- Tests: Vitest 5 + supertest; run with `tsx`

## Layout
```
src/
  server.ts          # API entry (port 3000)
  app.ts             # Express app: all routes, validation, error handler
  worker_runner.ts   # worker entry: startWorker()
  worker.ts          # claimDelivery, processDelivery, retry math, worker + reaper loops
  reaper.ts          # reapExpiredDeliveries()
  config/index.ts    # env-driven constants, validated at import
  db/pool.ts         # pg Pool
  db/migrate.ts      # runMigrations() using schema_migrations
  db/run-migrations.ts
  schemas/*.ts       # Zod schemas + validate() middleware
migrations/*.sql     # 001..011, applied in filename order
tests/*.test.ts      # 12 files, 56 tests
```

## Data model
- `endpoints(id, url, secret, active, created_at, description)`
- `events(id, type, payload JSONB, idempotency_key UNIQUE, created_at)`
- `deliveries(id, event_id, endpoint_id, attempt_count, status, next_attempt_at, locked_until, last_error)`
  - status ∈ `pending | in_flight | delivered | failed`
- `attempts(id, delivery_id, started_at, duration_ms, response_status, error)`
  - **No status column.** An "open" attempt = `response_status IS NULL AND error IS NULL`.
- `schema_migrations(filename, applied_at)`
- Indexes: partial indexes on `(next_attempt_at) WHERE status='pending'` and `(locked_until) WHERE status='in_flight'`, plus `attempts(delivery_id)`.

## Core flows

**Ingest.** `POST /events` inserts the event and one delivery per active endpoint in a single transaction.

**Claim (atomic).** `claimDelivery()`:
1. `BEGIN`
2. `SELECT id FROM deliveries WHERE status='pending' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`
3. `UPDATE ... SET status='in_flight', locked_until = now() + LEASE_SECONDS, attempt_count = attempt_count + 1 RETURNING *`
4. `INSERT INTO attempts (delivery_id) ... RETURNING id`
5. `COMMIT`, return the delivery with `attempt_id` attached

Claim + attempt creation are atomic: a delivery can never be `in_flight` without an attempt row.

**Deliver.** `processDelivery(delivery)` joins delivery/endpoint/event, POSTs the payload with `AbortSignal.timeout(REQUEST_TIMEOUT_MS)`, then writes `duration_ms`/`response_status`/`error` to the attempt via `delivery.attempt_id`, and calls `markDelivered` or `markFailed`.

**Fencing (critical invariant).**
```sql
markDelivered: UPDATE deliveries SET status='delivered' WHERE id=$1 AND status='in_flight' AND attempt_count=$2
markFailed:    UPDATE deliveries SET status='pending', next_attempt_at=now()+delay WHERE id=$1 AND status='in_flight' AND attempt_count=$2
```
`rowCount === 0` → throw. This prevents a zombie worker whose lease was reaped from overwriting the delivery.

**Retry.** `computeRetryDelayMs(attempt, {baseMs, capMs})` = full-jitter exponential: `floor(rand() * min(capMs, baseMs * 2^(attempt-1)))`. `MAX_ATTEMPTS` bounds it.

**Reaper.** Runs every `REAPER_INTERVAL_MS` inside each worker process:
```sql
UPDATE deliveries
SET status = CASE WHEN attempt_count < MAX_ATTEMPTS THEN 'pending' ELSE 'failed' END,
    locked_until = NULL, next_attempt_at = NOW(),
    last_error = 'lease expired (worker presumed dead)'
WHERE id IN (SELECT id FROM deliveries
             WHERE status='in_flight' AND locked_until < NOW()
             ORDER BY locked_until LIMIT 100 FOR UPDATE SKIP LOCKED)
RETURNING id, status;
```
Then, per reaped delivery, it **closes the open attempt row** (one attempt = one row):
```sql
UPDATE attempts SET error='lease expired'
WHERE id = (SELECT id FROM attempts
            WHERE delivery_id=$1 AND response_status IS NULL AND error IS NULL
            ORDER BY started_at DESC LIMIT 1)
```

## HTTP API
- `GET /health` — DB ping
- `POST /echo`
- `POST /endpoints` `{url}` → `{id, secret}`
- `POST /events` `{type, data, idempotency_key?}` → `{event_id, deliveries_created}`
- `GET /events?type&limit`, `GET /events/:id` (with aggregated deliveries)
- `GET /deliveries?status&endpoint_id&event_id&limit`, `GET /deliveries/:id` (with attempts)
- `POST /deliveries/:id/retry` — only from `failed`; resets `attempt_count=0`
- Unknown routes → 404 JSON; Zod errors → 400; unexpected → 500

Validation middleware (`schemas/validate.ts`) parses body/query/params and stores the coerced result in `req.validatedData`.

## Config (env)
| var | .env (dev) | .env.test |
|---|---|---|
| LEASE_SECONDS | 60 | 3 |
| REQUEST_TIMEOUT_MS | 10000 | — |
| POLL_INTERVAL_MS | 1000 | 10 |
| RETRY_BASE_MS / RETRY_CAP_MS | 100 / 2000 | — |
| MAX_ATTEMPTS | 8 | 5 |
| REAPER_INTERVAL_MS | 10000 | 500 |
| DB_PORT / DB_NAME | 5433 / webhooks_dev | 5433 / webhooks_test |

`config/index.ts` throws at import if a required number is missing/invalid.

## Testing
- `vitest.config.ts`: `fileParallelism: false`, `globalSetup: tests/global-setup.ts`, `setupFiles: tests/setup.ts`
- Global setup: loads `.env.test`, runs migrations
- `tests/setup.ts`: `TRUNCATE endpoints, events, deliveries, attempts RESTART IDENTITY CASCADE` before each test; `pool.end()` after all
- `tests/test_receiver.ts`: shared Express receiver on **port 4000** with mutable `receiverState` (status, delay, receivedSignal) for integration tests
- Integration tests spawn real workers with `spawn("npm", ["run", "worker"], { detached: true })`
- 12 files / 56 tests: endpoints, events, deliveries, health, routes, retry, retryDelay, maximum_attempts, worker, worker.concurrency, reaper, reaper_crash

## Key gotchas for anyone touching this
1. **`npm run worker` is a process tree**: npm → npx → tsx → node. Killing `npm` alone leaves the real worker alive. Spawn with `detached: true` and `process.kill(-pid, "SIGKILL")` to kill the group.
2. **Test workers must be cleaned up** (`try/finally`), or they keep polling `webhooks_test` and steal deliveries from later test files.
3. **`pending` is transient** in the crash test: the reaper sets it and the next claim takes it within ~10 ms, so polling every 100 ms misses it. Assert on `delivered` instead.
4. **Lease is 3 s in tests**, so a reaped delivery takes ~3 s + poll + 1 s receiver delay to recover.
5. The reaper runs inside every worker process (`startWorker()` calls `startReaper()` unawaited).

## Recent changes (current state)
- `reaper.ts`: attempt handling changed from `INSERT` to `UPDATE` (closes the abandoned attempt instead of creating a phantom one).
- `worker.ts`: attempt row creation moved into `claimDelivery`'s transaction; `processDelivery` uses `delivery.attempt_id`.
- `tests/reaper.test.ts`: fixtures create an open attempt row; unexpired test asserts it is untouched.
- `tests/reaper_crash.test.ts`: group-kill via detached spawn, `try/finally` cleanup of both workers, `afterAll` closes port 4000, no pre-kill exit wait.
- All 56 tests pass; `tsc --noEmit` clean.

## Known gaps
- No auth/signature verification on outbound webhooks (secret is generated but unused).
- No idempotency handling on the receiver side beyond the DB unique key.
- The reaper's `UPDATE` and the claim both rely on `FOR UPDATE SKIP LOCKED`; correctness assumes Postgres READ COMMITTED (the default).
- `REAPER_INTERVAL_MS` is not included in the config validation loop.
