# WebhookProject — Context Brief

## What it is
A self-hosted webhook delivery service (like a mini Svix/Hookdeck). Producers POST events; the service fans each event out to every active endpoint as an HTTP POST, with retries, leases, HMAC-signed deliveries, and a crash-recovery reaper. Written as a learning/portfolio project, so comments in the code are verbose and explanatory.

## Stack
- TypeScript, ESM (`"type": "module"`, `module: nodenext`), Node 26
- Express 5, `pg` (raw SQL, no ORM), Zod for validation, dotenv
- HMAC-SHA256 signing via `node:crypto`
- PostgreSQL 16 via Docker Compose, exposed on **port 5433** for host access
- Tests: Vitest 5 + supertest; test workers run with `tsx`
- Docker: multi-stage `node:26-alpine` image; Compose services `postgres`, `api`, `worker`

## Layout
```
src/
  server.ts          # API entry (port 3000)
  app.ts             # Express app: all routes, validation, error handler
  worker_runner.ts   # worker entry: startWorker()
  worker.ts          # claimDelivery, processDelivery, signing call, retry math, worker + reaper loops
  reaper.ts          # reapExpiredDeliveries()
  signing.ts         # signPayload(): HMAC-SHA256, returns "v1,<base64>"
  config/index.ts    # env-driven constants, validated at import
  db/pool.ts         # pg Pool
  db/migrate.ts      # runMigrations() using schema_migrations
  db/run-migrations.ts # CLI entry for migrations
  schemas/*.ts       # Zod schemas + validate() middleware
  types/express.d.ts # adds req.validatedData
migrations/*.sql     # 001..005 and 007..013 (no 006), applied in filename order
bench/seed_deliveries.sql # manual 200k-delivery benchmark seed; never run automatically
bench/results.md     # generated benchmark output from scripts/bench.ts
scripts/bench.ts     # benchmark harness: webhooks_bench + local receiver + detached workers
.env.bench.example   # documented bench env (copy to gitignored .env.bench)
dummydata.sql        # manual demo seed; never run automatically
test.sql             # manual EXPLAIN benchmark query
receiver/server.js   # host-side demo runner for tests/test_receiver.ts (run with tsx)
tests/*.test.ts      # 13 test files / 65 tests
tests/global-setup.ts, tests/setup.ts, tests/test_receiver.ts
Dockerfile           # deps -> build (tsc) -> runtime
docker-compose.yml   # postgres + api + worker
.dockerignore        # node_modules, dist, .git, .env*, tests, ProjectArch.png
.env.example         # documented env defaults
```

## Data model
- `endpoints(id, url, secret, active, created_at, description)`
  - `description` added by migration 005; it is nullable and not set by any API route.
- `events(id, type, payload JSONB, idempotency_key UNIQUE, created_at)`
- `deliveries(id, event_id, endpoint_id, attempt_count, status, next_attempt_at, locked_until, last_error, delivered_at)`
  - `status ∈ pending | in_flight | delivered | failed` (CHECK constraint)
  - `last_error` added by migration 010.
  - `delivered_at` (timestamptz, nullable) added by migration 013; `markDelivered` sets it to `now()` in the same UPDATE that marks the delivery delivered.
  - FKs use `ON DELETE RESTRICT`.
- `attempts(id, delivery_id, started_at, duration_ms, response_status, error)`
  - **No status column.** An "open" attempt = `response_status IS NULL AND error IS NULL`.
  - FK uses `ON DELETE RESTRICT`.
- `schema_migrations(id, filename UNIQUE, applied_at)` — created by the migration runner, not by a migration file.

Migrations that exist today:
- `001_create_endpoints.sql`
- `002_create_events.sql`
- `003_create_deliveries.sql`
- `004_create_attempts.sql`
- `005_add_description_to_endpoints.sql`
- `007_indexing_attempt_count.sql`
- `008_indexing_reaper.sql`
- `009_other_indexings.sql`
- `010_error_column.sql`
- `011_indexing_locked_unitl.sql`
- `012_drop_duplicate_inflight_index.sql`
- `013_delivered_at.sql`

There is intentionally no `006`. It was the 200k-delivery seed; its SQL now lives in `bench/seed_deliveries.sql`.

Indexes:
- `idx_deliveries_pending_next_attempt` on `(next_attempt_at) WHERE status = 'pending'` (007)
- `idx_deliveries_inflight_locked_until` on `(locked_until) WHERE status = 'in_flight'` (008)
- `idx_deliveries_event_id` on `(event_id)` (009)
- `idx_deliveries_endpoint_status` on `(endpoint_id, status)` (009)
- `idx_attempts_delivery_id` on `(delivery_id)` (009)

Migration 011 created a second partial index on `(locked_until) WHERE status = 'in_flight'` under the name `idx_deliveries_in_flight_locked_until`; migration 012 drops it, keeping the 008 index `idx_deliveries_inflight_locked_until`.

## Core flows

**Ingest / idempotent publish.** `POST /events` accepts `{type, data, idempotency_key?}`:
1. If `idempotency_key` is missing, the server generates `crypto.randomUUID()`.
2. One transaction:
   - `INSERT INTO events (type, payload, idempotency_key) VALUES ($1,$2,$3) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`
   - If `rowCount === 0`, the event already exists: `SELECT * FROM events WHERE idempotency_key = $1`, `COMMIT`, return `201 {event_id, deliveries_created: 0}`. No new deliveries are created on replay.
   - Otherwise insert deliveries for every active endpoint in the same transaction:
     `INSERT INTO deliveries (event_id, endpoint_id) SELECT $1, id FROM endpoints WHERE active = TRUE`
   - `COMMIT`, return `201 {event_id, deliveries_created}`.
3. On error: `ROLLBACK` and pass the error to the error handler.

**Claim (atomic).** `claimDelivery()`:
1. `BEGIN`
2. `SELECT id FROM deliveries WHERE status='pending' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`
3. `UPDATE ... SET status='in_flight', locked_until = now() + make_interval(secs => LEASE_SECONDS), attempt_count = attempt_count + 1 RETURNING *`
4. `INSERT INTO attempts (delivery_id) ... RETURNING id`
5. `COMMIT`, return the delivery with `attempt_id` attached

Claim + attempt creation are atomic: a delivery can never be `in_flight` without an attempt row.

**Deliver + signing.** `processDelivery(delivery)`:
1. Joins delivery/endpoint/event and builds:
   `payload = { type, timestamp: event.created_at, data: event.payload }`
2. Stringifies **once**: `const body = JSON.stringify(payload)`. The same string is signed and sent as the request body.
3. Generates a **fresh Unix-seconds timestamp for every attempt**:
   `const unixTimestamp = Math.floor(Date.now() / 1000)`
4. Signs with `signPayload(endpoint.secret, delivery.id, unixTimestamp, body)`:
   - Requires `secret` to start with `whsec_`; the key is the Base64-decoded remainder.
   - Message: `` `${id}.${timestampSec}.${body}` ``
   - `HMAC-SHA256(key, message)` → Base64 digest → header value `v1,<base64>`.
5. POSTs with headers:
   - `Content-Type: application/json`
   - `webhook-id: <delivery.id>` (the delivery id, not the event id)
   - `webhook-timestamp: <unixTimestamp>` (string)
   - `webhook-signature: v1,<base64>`
   - Uses `AbortSignal.timeout(REQUEST_TIMEOUT_MS)` and `redirect: "manual"`.
6. On a 2xx response: update the attempt row (`duration_ms`, `response_status`, `error = NULL`), then `markDelivered` (fenced). `markDelivered` also sets `delivered_at = now()` in the same `UPDATE`.
7. On a non-2xx response: update the attempt row with the status/error. If `attempt_count >= MAX_ATTEMPTS`, call `markPermanentlyFailed` (fenced) and return. Otherwise throw, which falls into the catch path.
8. On a thrown error (network failure, timeout, invalid signing secret, missing joined rows): update the attempt row with `response_status = NULL`. If `attempt_count >= MAX_ATTEMPTS`, call `markPermanentlyFailed`; otherwise compute the jitter delay and call `markFailed`.

**Fencing (critical invariant).** `markDelivered`, `markFailed`, and `markPermanentlyFailed` all use:
```sql
WHERE id = $1 AND status = 'in_flight' AND attempt_count = $N
```
`rowCount === 0` → throw. This prevents a zombie worker whose lease was reaped from overwriting the delivery. The non-2xx `MAX_ATTEMPTS` branch also goes through `markPermanentlyFailed`, so every terminal transition is fenced on the attempt_count the worker actually claimed.

**Retry.** `computeRetryDelayMs(attempt, {baseMs, capMs})` = full-jitter exponential: `floor(rand() * min(capMs, baseMs * 2^(attempt-1)))`. `MAX_ATTEMPTS` bounds it; `attempt_count` is incremented at claim time, so the first attempt has count 1. `markFailed` itself always writes `pending` — it never checks `MAX_ATTEMPTS`. The max-attempts decision is made by the caller:
- non-2xx response: `markPermanentlyFailed` (fenced `failed` update);
- thrown error: `markPermanentlyFailed` (also `failed`).

**Reaper.** `reapExpiredDeliveries()` runs every `REAPER_INTERVAL_MS` inside each worker process. Both updates are in **one transaction** (`BEGIN` … `COMMIT`, `ROLLBACK` on error):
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
Then `COMMIT`.

**Worker loop.** `startWorker(signal?)` logs, calls `startReaper()` **unawaited**, then loops: claim → process → repeat; sleeps `POLL_INTERVAL_MS` when there is nothing pending; catches per-iteration errors and sleeps `POLL_INTERVAL_MS`. The `AbortSignal` only stops the claim loop; `startReaper()` takes no signal, so the reaper keeps running until the process exits.

## HTTP API
- `GET /health` — DB ping; `200 {status:"ok",db:"up"}` or `503`.
- `POST /echo` — echoes the JSON body; also usable as a trivial demo receiver.
- `POST /endpoints` `{url}` → `201 {message, id, secret}`; secret is `whsec_` + 24 random bytes Base64.
- `POST /events` `{type, data, idempotency_key?}` → `201 {event_id, deliveries_created}` (see idempotent publish above).
- `GET /events?type&limit` → `{message, data: rows}` (plain array); `GET /events/:id` (with aggregated deliveries).
- `GET /deliveries?status&endpoint_id&event_id&limit` → `{message, data: rows}` (plain array); `GET /deliveries/:id` (with attempts).
- `POST /deliveries/:id/retry` — only from `failed`; resets `attempt_count=0`, `next_attempt_at=NOW()`, `locked_until=NULL`; `404` if missing, `409` if not failed.
- Unknown routes → `404 {error:"404 Not found"}`; Zod errors → `400 {error:"Validation failed", details}`; invalid JSON → `400 {error:"Invalid json"}`; unexpected → `500`.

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

`config/index.ts` validates all seven numeric values at import and throws if any is missing, non-finite, or ≤ 0. `REAPER_INTERVAL_MS` is included in that validation loop.

`.env.example` documents every variable (DB_*, PORT, and the seven worker settings). Compose supplies its own defaults, so a `.env` is optional for `docker compose up`.

## Docker
Three Compose services:

**`postgres`**
- `postgres:16`, `restart: unless-stopped`.
- Host port `5433` → container `5432`; volume `pgdata:/var/lib/postgresql/data`.
- `POSTGRES_USER/PASSWORD/DB` from `${DB_USER:-postgres}`, `${DB_PASSWORD:-postgres}`, `${DB_NAME:-webhooks_dev}`.
- Healthcheck: `pg_isready -U $$POSTGRES_USER -d $$POSTGRES_DB` every 5s (the `$$` keeps Compose from interpolating; the shell inside the container reads its own env).

**`api`**
- Built from `Dockerfile` (multi-stage `node:26-alpine`: `npm ci` → `npm run build` → `npm ci --omit=dev`, copy `dist/` and `migrations/`, run as `USER node`).
- Host port `3000` → `3000`; `init: true`; `restart: unless-stopped`.
- `depends_on: postgres: condition: service_healthy`.
- Environment: `DB_HOST=postgres`, `DB_PORT=5432`, plus DB credentials and `PORT=3000`.
- Migrations run before the server accepts requests:
  `sh -c "node dist/db/run-migrations.js && exec node dist/server.js"`.
  `exec` makes Node the process that receives signals.
- Healthcheck: Node `fetch('http://localhost:3000/health')` every 10s, 5 retries, `start_period: 30s`.

**`worker`**
- Same image (`image: webhook-api`, `build: .`), no published ports; `init: true`; `restart: unless-stopped`.
- `extra_hosts: host.docker.internal:host-gateway` so it can reach a receiver running on the host (Linux).
- Started directly with Node, not npm: `command: ["node", "dist/worker_runner.js"]`.
- `depends_on: api: condition: service_healthy` — this is how the worker waits for migrations to finish (API health implies migrations ran and the DB answers).
- Environment: `DB_HOST=postgres`, `DB_PORT=5432`, DB credentials, and all seven worker settings (`LEASE_SECONDS`, `REQUEST_TIMEOUT_MS`, `POLL_INTERVAL_MS`, `RETRY_BASE_MS`, `RETRY_CAP_MS`, `MAX_ATTEMPTS`, `REAPER_INTERVAL_MS`) with Compose defaults.

Env handling:
- Compose interpolates `${VAR:-default}` from the shell or the project `.env`.
- `.env` is gitignored; `.env.example` is committed.
- `.dockerignore` excludes `.env*`, `node_modules`, `dist`, `.git`, `tests`, and `ProjectArch.png`.
- The runtime image copies the package manifests (for `npm ci --omit=dev`), `dist/`, and `migrations/`; `bench/`, `receiver/`, `tests/`, `dummydata.sql`, and `test.sql` are not in the image.

Migrations are only run by the `api` container. The runner reads `migrations/` from the working directory (`/app`), applies unapplied files in filename order, records them in `schema_migrations`, and ignores recorded files that no longer exist on disk.

## Benchmark harness
`npm run bench -- --n=10000 --workers=1,3,5 --delay=0,50 --out=bench/results.md` runs `scripts/bench.ts`. Defaults match those flags.

- It loads `.env.bench` with dotenv **before** dynamically importing `src/db/migrate.ts` / `src/db/pool.ts`, so config/pool see the bench values at import time.
- It refuses to run unless `DB_NAME=webhooks_bench`; it creates that database by connecting to `postgres` if needed, then runs the existing migrations. `.env.bench` is gitignored; `.env.bench.example` is committed.
- It starts a minimal receiver on **port 4100** (drains the body, waits the configured delay, returns 200, increments a counter; no per-request logging).
- Workers are spawned directly as `node --import tsx src/worker_runner.ts` with `detached: true` and the bench env, and killed as a process group with `process.kill(-pid, "SIGKILL")` in `try/finally`.
- For each `(workers, delay)` combination it truncates the tables, inserts one endpoint/event and N pending deliveries with a single `INSERT ... SELECT generate_series`, records `t0`, polls every 200 ms until `delivered = N` (10 minute timeout), records `t1`, and kills the workers.
- Throughput is `N / (t1 - t0)`; p50/p95/max latency is `delivered_at - t0` via `percentile_cont`.
- Correctness failures exit non-zero: `delivered = N`, zero pending/in-flight/failed, exactly one attempt row per delivery, and receiver counter `= N`.
- Output includes date, Node/Postgres versions, CPU/cores/RAM, N, config, exact reproduce command, and the results table. `bench/results.md` ends with: `Local receiver, single machine, no network latency; not a production claim.`

## Testing
Current run (`npm test`):
```
Test Files  13 passed (13)
Tests       65 passed (65)
```

Test files (13): `deliveries`, `endpoints`, `events`, `health`, `maximum_attempts`, `reaper_crash`, `reaper`, `retry`, `retryDelay`, `routes`, `signing`, `worker`, `worker.concurrency`.

Infrastructure:
- `vitest.config.ts`: `fileParallelism: false`, `globalSetup: tests/global-setup.ts`, `setupFiles: tests/setup.ts`.
- `tests/global-setup.ts`: loads `.env.test` with `override: true`, runs `runMigrations()` against `webhooks_test`, closes the pool. **It does not create the database** — `webhooks_test` must already exist.
- `tests/setup.ts`: before each test, `TRUNCATE endpoints, events, deliveries, attempts RESTART IDENTITY CASCADE`; after all tests, `pool.end()`.
- `tests/test_receiver.ts`: shared Express receiver on **port 4000**. Handles `POST /webhook` (verifies HMAC signature and ±5-minute timestamp skew, looks up the endpoint secret from the DB unless `receiverState.secret` is fixed, logs headers/body) and `POST /fail` (always 500). Mutable `receiverState` exposes `payload`, `responseStatus`, `delayMs`, `concurencyDelay`, `receivedSignal`, `secret`, `lastAuthError`; `count.requestCount` tracks accepted requests.
- Integration tests spawn real workers with `spawn("npm", ["run", "worker"], { detached: true })` and kill the whole process group (`process.kill(-pid, ...)`); `reaper_crash` uses SIGKILL, `worker.concurrency` uses SIGTERM. `npm run worker` = `npx tsx src/worker_runner.ts`.
- `worker.concurrency.test.ts` inserts 1,000 deliveries and runs three workers.
- Tests require port 4000 to be free; a leftover host receiver causes `EADDRINUSE`.
- `receiver/server.js` is a host-side demo entry point: `npx tsx receiver/server.js`. It imports the TypeScript file `tests/test_receiver.ts` using the `../tests/test_receiver.js` specifier, which only `tsx` resolves; plain `node` cannot.

## Key gotchas for anyone touching this
1. **`npm run worker` is a process tree**: npm → npx → tsx → node. Killing `npm` alone leaves the real worker alive. Spawn with `detached: true` and `process.kill(-pid, ...)` to kill the group.
2. **Test workers must be cleaned up** (`try/finally`), or they keep polling `webhooks_test` and steal deliveries from later test files.
3. **`pending` is transient** in the crash test: the reaper sets it and the next claim takes it within ~10 ms, so polling every 100 ms misses it. Assert on `delivered` instead.
4. **Lease is 3 s in tests**, so a reaped delivery takes ~3 s + poll + 1 s receiver delay to recover.
5. The reaper runs inside every worker process (`startWorker()` calls `startReaper()` unawaited), and `startReaper()` has no abort signal.
6. **`webhooks_test` must pre-exist.** Nothing in the repo creates it; `docker compose down -v` removes it and `npm test` then fails until it is recreated.
7. **Port 4000 must be free** before running tests. A leftover `receiver/server.js` (including its child process after killing only `npx`) causes `EADDRINUSE` in `signing.test.ts`.
8. **The 200k benchmark seed is manual.** `bench/seed_deliveries.sql` inserts nothing unless at least one event and one endpoint already exist.
9. **`dummydata.sql` endpoints have non-`whsec_` secrets** (`secret_123`, `secret_456`), so deliveries to them throw in `signPayload` and eventually reach `MAX_ATTEMPTS`.

## Recent changes (current state)
- **Signing is implemented**: `src/signing.ts`, the worker sends `webhook-id`/`webhook-timestamp`/`webhook-signature`, and `tests/signing.test.ts` verifies it with `tests/test_receiver.ts`.
- **Max-attempts fix for thrown errors**: `processDelivery` now checks `attempt_count >= MAX_ATTEMPTS` in the catch path and calls `markPermanentlyFailed` instead of retrying forever. Previously invalid-secret/network errors bypassed the cap.
- **Seed data separated from migrations**: `migrations/006_seeding_deliveries.sql` was removed; the 200k seed is now `bench/seed_deliveries.sql`; `dummydata.sql` remains a manual demo seed.
- **Docker setup added**: `Dockerfile` (multi-stage), `docker-compose.yml` (`postgres`/`api`/`worker`), `.dockerignore`, `.env.example`; API runs migrations before listening, worker runs directly with `node`, and the worker has `host.docker.internal` access.
- **Migration 012** drops the duplicate `idx_deliveries_in_flight_locked_until` index created by 011; the 008 index remains.
- **Migration 013** adds `deliveries.delivered_at`; `markDelivered` sets it to `now()`.
- **MAX_ATTEMPTS fencing**: the non-2xx branch now calls `markPermanentlyFailed`, so a stale worker cannot fail a delivery that was re-claimed with a different `attempt_count`.
- **List responses fixed**: `GET /events` and `GET /deliveries` return plain row arrays under `data`.
- **Benchmark harness added**: `scripts/bench.ts`, `.env.bench.example`, and the `npm run bench` script measure the delivery path against `webhooks_bench` and fail on correctness mismatches. A smoke run with `--n=2000` passed all checks.
- All 65 tests pass; `tsc --noEmit` is clean.

## Known gaps
- **No authentication/authorization on the HTTP API.** Any client can create endpoints and publish events.
- **No production receiver in the repo.** Signature verification lives only in the test receiver; the service is the sender.
- **Receiver-side idempotency is not implemented.** The DB unique key dedupes events, but consumers are not given an idempotency mechanism beyond `webhook-id` (delivery id).
- **Event replay does not re-fan-out.** A duplicate `POST /events` returns `201` with the existing `event_id` and `deliveries_created: 0`; if the original publish had no active endpoints, a later replay still creates none. Clients that omit `idempotency_key` get a random UUID and cannot dedupe.
- **`markFailed` never sets `failed`.** It always writes `pending`; the max-attempts decision is made by its callers (`markPermanentlyFailed` for both non-2xx responses and thrown errors).
- **The reaper's two updates are in one transaction.** The delivery `UPDATE` and the per-delivery attempt-closing `UPDATE`s run between a single `BEGIN` and `COMMIT`, with `ROLLBACK` on error, so a mid-loop failure rolls back both.
- **The reaper is unstoppable.** `startReaper()` has no `AbortSignal`, so aborting `startWorker()` in tests stops only the claim loop; the reaper continues until the process exits.
- **No graceful shutdown handlers.** Neither `server.ts` nor `worker_runner.ts` handles SIGTERM/SIGINT explicitly; Compose relies on `init: true` and `exec` so signals at least reach Node.
- **`webhooks_test` is not created by the repo.** `npm test` requires the database to exist; a fresh volume or `down -v` breaks the suite until it is created.
- **Demo/bench data is manual and can fail signing.** `dummydata.sql` uses non-`whsec_` secrets, and `bench/seed_deliveries.sql` needs existing events/endpoints to insert rows.
- **`receiver/server.js` is host-only.** It imports a `.ts` file and needs `tsx`; `tests/` is excluded from the image, so it cannot run inside the API image as-is.
- **The reaper/claim correctness assumes READ COMMITTED** (Postgres default) and `FOR UPDATE SKIP LOCKED`.
