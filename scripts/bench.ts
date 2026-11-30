// Benchmark harness for the webhook delivery path.
//
// This script is standalone on purpose:
//   - it loads .env.bench BEFORE importing config/pool (those read env at import time)
//   - it only ever uses the isolated webhooks_bench database
//   - it starts a tiny local receiver and real detached worker processes
//   - it verifies that every delivery was delivered exactly once
//
// Run with:
//   npm run bench -- --n=10000 --workers=1,3,5 --delay=0,50 --out=bench/results.md

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { cpus, totalmem } from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { Client, type Pool } from "pg";

const BENCH_DB = "webhooks_bench";
const RECEIVER_PORT = 4100;
const RECEIVER_URL = `http://localhost:${RECEIVER_PORT}/hook`;
const POLL_MS = 200;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const WORKER_START_TIMEOUT_MS = 5000;

type Options = {
    n: number;
    workers: number[];
    delays: number[];
    out: string;
};

type Result = {
    workers: number;
    delay: number;
    throughput: number;
    p50: number;
    p95: number;
    maxMs: number;
};

type Receiver = {
    server: Server;
    count: number;
    delayMs: number;
};

type Worker = {
    child: ChildProcess;
    stderr: string;
};

function usage(): string {
    return [
        "Usage: npm run bench -- [options]",
        "",
        "Options:",
        "  --n=<number>          deliveries per run (default: 10000)",
        "  --workers=<list>      comma-separated worker counts (default: 1,3,5)",
        "  --delay=<list>        comma-separated receiver delays in ms (default: 0,50)",
        "  --out=<path>          markdown output path (default: bench/results.md)",
        "  --help                show this help",
    ].join("\n");
}

function parsePositiveInt(value: string, flag: string): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`${flag} must be a positive integer`);
    }
    return n;
}

function parseIntList(value: string, flag: string, minimum: number): number[] {
    const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) {
        throw new Error(`${flag} must contain at least one integer`);
    }

    return parts.map((part) => {
        const n = Number(part);
        if (!Number.isInteger(n) || n < minimum) {
            throw new Error(`${flag} values must be integers >= ${minimum}`);
        }
        return n;
    });
}

function parseArgs(argv: string[]): Options {
    const options: Options = {
        n: 10000,
        workers: [1, 3, 5],
        delays: [0, 50],
        out: "bench/results.md",
    };

    for (const arg of argv) {
        if (arg === "--help" || arg === "-h") {
            console.log(usage());
            process.exit(0);
        }

        const separator = arg.indexOf("=");
        if (separator === -1) {
            throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
        }

        const key = arg.slice(0, separator);
        const value = arg.slice(separator + 1);

        switch (key) {
            case "--n":
                options.n = parsePositiveInt(value, "--n");
                break;
            case "--workers":
                options.workers = parseIntList(value, "--workers", 1);
                break;
            case "--delay":
                options.delays = parseIntList(value, "--delay", 0);
                break;
            case "--out":
                if (value.length === 0) {
                    throw new Error("--out must not be empty");
                }
                options.out = value;
                break;
            default:
                throw new Error(`Unknown argument: ${key}\n\n${usage()}`);
        }
    }

    return options;
}

function parseArgsSafe(argv: string[]): Options {
    try {
        return parseArgs(argv);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(value: number, digits = 2): number {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

function envValue(key: string): string {
    return process.env[key] ?? "unset";
}

// The receiver is deliberately dumb: it drains the body, waits, returns 200,
// and bumps a counter. Signature verification is already covered by the tests.
async function startReceiver(): Promise<Receiver> {
    const receiver: Receiver = {
        server: createServer(),
        count: 0,
        delayMs: 0,
    };

    receiver.server.on("request", (req, res) => {
        // Drain and discard the body. No per-request logging here.
        req.on("data", () => {});
        req.on("end", () => {
            setTimeout(() => {
                receiver.count += 1;
                res.writeHead(200, { "content-type": "application/json" });
                res.end('{"ok":true}');
            }, receiver.delayMs);
        });
    });

    await new Promise<void>((resolve, reject) => {
        receiver.server.once("error", reject);
        receiver.server.listen(RECEIVER_PORT, () => {
            receiver.server.off("error", reject);
            resolve();
        });
    });

    return receiver;
}

async function stopReceiver(receiver: Receiver): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        receiver.server.close((error) => {
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        });
        // The workers are already killed, but make sure idle keep-alive sockets
        // cannot keep server.close() waiting.
        receiver.server.closeAllConnections();
    });
}

async function ensureBenchDatabase(): Promise<void> {
    const admin = new Client({
        host: envValue("DB_HOST"),
        port: Number(envValue("DB_PORT")),
        user: envValue("DB_USER"),
        password: envValue("DB_PASSWORD"),
        database: "postgres",
    });

    await admin.connect();
    try {
        const existing = await admin.query(
            "SELECT 1 FROM pg_database WHERE datname = $1",
            [BENCH_DB],
        );

        if ((existing.rowCount ?? 0) === 0) {
            // BENCH_DB is a hard-coded identifier, not user input.
            await admin.query(`CREATE DATABASE ${BENCH_DB}`);
            console.log(`Created database ${BENCH_DB}`);
        }
    } finally {
        await admin.end();
    }
}

function spawnWorkers(count: number): Worker[] {
    const workers: Worker[] = [];

    for (let i = 0; i < count; i++) {
        // Spawn the same entry point npm run worker uses, but directly through
        // node so detached:true gives us a process group we can kill with -pid.
        const child = spawn(
            process.execPath,
            ["--import", "tsx", "src/worker_runner.ts"],
            {
                cwd: process.cwd(),
                detached: true,
                env: { ...process.env, DB_NAME: BENCH_DB },
                // stdout is ignored (the worker logs every claim); stderr is kept
                // only so a failed start can be reported.
                stdio: ["ignore", "ignore", "pipe"],
            },
        );

        const worker: Worker = { child, stderr: "" };
        child.stderr?.on("data", (chunk: Buffer) => {
            worker.stderr = (worker.stderr + chunk.toString()).slice(-4000);
        });
        child.on("error", (error) => {
            worker.stderr += `spawn error: ${error.message}\n`;
        });

        workers.push(worker);
    }

    return workers;
}

function killWorkers(workers: Worker[]): void {
    for (const worker of workers) {
        const pid = worker.child.pid;
        if (!pid) {
            continue;
        }

        try {
            // Negative pid means the whole process group created by detached:true.
            process.kill(-pid, "SIGKILL");
        } catch {
            // The group may already be gone; try the child directly as a fallback.
            try {
                worker.child.kill("SIGKILL");
            } catch {
                // Already exited.
            }
        }
    }
}

function workerProblems(workers: Worker[]): string[] {
    const problems: string[] = [];

    for (let i = 0; i < workers.length; i++) {
        const worker = workers[i];
        if (!worker) {
            continue;
        }

        if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
            problems.push(
                `worker ${i + 1} exited early (code=${worker.child.exitCode}, signal=${worker.child.signalCode})` +
                    (worker.stderr ? `\n${worker.stderr}` : ""),
            );
        }
    }

    return problems;
}

// Verify quickly that the workers actually reached webhooks_bench. If they were
// pointed at another database this fails in seconds instead of waiting for the
// full ten-minute timeout.
async function waitForFirstClaim(pool: Pool, workers: Worker[]): Promise<void> {
    const deadline = Date.now() + WORKER_START_TIMEOUT_MS;

    while (Date.now() < deadline) {
        const problems = workerProblems(workers);
        if (problems.length > 0) {
            throw new Error(`Worker failed to start:\n${problems.join("\n")}`);
        }

        const result = await pool.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM attempts",
        );
        if ((result.rows[0]?.count ?? 0) > 0) {
            return;
        }

        await sleep(100);
    }

    throw new Error(
        `No worker claimed a delivery from ${BENCH_DB} within ${WORKER_START_TIMEOUT_MS}ms; check .env.bench and worker startup.`,
    );
}

async function waitForDelivered(pool: Pool, n: number): Promise<number> {
    const deadline = Date.now() + RUN_TIMEOUT_MS;

    while (true) {
        const result = await pool.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM deliveries WHERE status = 'delivered'",
        );
        const delivered = result.rows[0]?.count ?? 0;

        if (delivered >= n || Date.now() >= deadline) {
            return Date.now();
        }

        await sleep(POLL_MS);
    }
}

async function runCombo(
    pool: Pool,
    receiver: Receiver,
    n: number,
    workerCount: number,
    delay: number,
): Promise<Result> {
    // Each combination starts from an empty, deterministic database.
    await pool.query(
        "TRUNCATE endpoints, events, deliveries, attempts RESTART IDENTITY CASCADE",
    );

    receiver.count = 0;
    receiver.delayMs = delay;

    // The endpoint secret must be a valid whsec_ + base64 value or signPayload
    // rejects every delivery.
    const secret = `whsec_${randomBytes(24).toString("base64")}`;

    const endpointResult = await pool.query<{ id: string }>(
        "INSERT INTO endpoints (url, secret) VALUES ($1, $2) RETURNING id",
        [RECEIVER_URL, secret],
    );
    const endpointId = endpointResult.rows[0]?.id;
    if (!endpointId) {
        throw new Error("Failed to insert the bench endpoint");
    }

    const eventResult = await pool.query<{ id: string }>(
        "INSERT INTO events (type, payload, idempotency_key) VALUES ($1, $2::jsonb, $3) RETURNING id",
        [
            "bench.delivery",
            JSON.stringify({ bench: true, n }),
            `bench-${Date.now()}-${randomBytes(4).toString("hex")}`,
        ],
    );
    const eventId = eventResult.rows[0]?.id;
    if (!eventId) {
        throw new Error("Failed to insert the bench event");
    }

    // One INSERT ... SELECT generate_series, as requested.
    await pool.query(
        `INSERT INTO deliveries (event_id, endpoint_id, status, next_attempt_at)
         SELECT $1, $2, 'pending', now()
         FROM generate_series(1, $3::int)`,
        [eventId, endpointId, n],
    );

    const t0 = Date.now();
    const workers = spawnWorkers(workerCount);
    let t1 = t0;

    try {
        await waitForFirstClaim(pool, workers);
        t1 = await waitForDelivered(pool, n);

        const problems = workerProblems(workers);
        if (problems.length > 0) {
            throw new Error(`Worker process exited during the run:\n${problems.join("\n")}`);
        }
    } finally {
        killWorkers(workers);
        // Give SIGKILL a moment to close the workers' database connections before
        // the next combination truncates the tables again.
        await sleep(200);
    }

    const latencyResult = await pool.query<{
        p50: number | null;
        p95: number | null;
        max_ms: number | null;
    }>(
        `SELECT
            percentile_cont(0.5) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM (delivered_at - $1::timestamptz)) * 1000
            ) AS p50,
            percentile_cont(0.95) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM (delivered_at - $1::timestamptz)) * 1000
            ) AS p95,
            max(EXTRACT(EPOCH FROM (delivered_at - $1::timestamptz)) * 1000) AS max_ms
         FROM deliveries
         WHERE status = 'delivered' AND delivered_at IS NOT NULL`,
        [new Date(t0)],
    );

    const latency = latencyResult.rows[0];
    const p50 = Number(latency?.p50 ?? 0);
    const p95 = Number(latency?.p95 ?? 0);
    const maxMs = Number(latency?.max_ms ?? 0);

    const elapsedSeconds = Math.max((t1 - t0) / 1000, 0.001);
    const throughput = n / elapsedSeconds;

    const statusResult = await pool.query<{ status: string; count: number }>(
        "SELECT status, count(*)::int AS count FROM deliveries GROUP BY status",
    );
    const counts = new Map(statusResult.rows.map((row) => [row.status, row.count]));
    const deliveredCount = counts.get("delivered") ?? 0;
    const total = statusResult.rows.reduce((sum, row) => sum + row.count, 0);

    const attemptsResult = await pool.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM deliveries d
         WHERE (SELECT count(*) FROM attempts a WHERE a.delivery_id = d.id) <> 1`,
    );
    const attemptsBad = attemptsResult.rows[0]?.count ?? 0;

    const problems: string[] = [];
    if (deliveredCount !== n) {
        problems.push(`delivered=${deliveredCount}, expected ${n}`);
    }
    if (total !== n) {
        problems.push(`total deliveries=${total}, expected ${n}`);
    }
    for (const status of ["pending", "in_flight", "failed"]) {
        const count = counts.get(status) ?? 0;
        if (count !== 0) {
            problems.push(`${status}=${count}, expected 0`);
        }
    }
    if (attemptsBad !== 0) {
        problems.push(`${attemptsBad} deliveries do not have exactly one attempt row`);
    }
    if (receiver.count !== n) {
        problems.push(`receiver counter=${receiver.count}, expected ${n}`);
    }

    if (problems.length > 0) {
        throw new Error(
            `Correctness check failed for workers=${workerCount}, delay=${delay}ms:\n- ${problems.join("\n- ")}`,
        );
    }

    return {
        workers: workerCount,
        delay,
        throughput: round(throughput),
        p50: round(p50),
        p95: round(p95),
        maxMs: round(maxMs),
    };
}

function buildMarkdown(
    options: Options,
    results: Result[],
    postgresVersion: string,
    startedAt: Date,
): string {
    const cpu = cpus()[0]?.model ?? "unknown";
    const cores = cpus().length;
    const ramGiB = totalmem() / 1024 ** 3;
    const reproduceArgs = process.argv.slice(2).join(" ");
    const reproduce = reproduceArgs
        ? `npm run bench -- ${reproduceArgs}`
        : "npm run bench";

    const lines = [
        "# Webhook delivery benchmark",
        "",
        `- Date: ${startedAt.toISOString()}`,
        `- Node: ${process.version}`,
        `- PostgreSQL: ${postgresVersion}`,
        `- CPU: ${cpu}`,
        `- Logical cores: ${cores}`,
        `- RAM: ${ramGiB.toFixed(1)} GiB`,
        `- Deliveries per run (N): ${options.n}`,
        "",
        "## Configuration",
        "",
        `- Workers: ${options.workers.join(", ")}`,
        `- Receiver delays (ms): ${options.delays.join(", ")}`,
        `- Database: ${BENCH_DB} on ${envValue("DB_HOST")}:${envValue("DB_PORT")}`,
        `- LEASE_SECONDS: ${envValue("LEASE_SECONDS")}`,
        `- POLL_INTERVAL_MS: ${envValue("POLL_INTERVAL_MS")}`,
        `- REQUEST_TIMEOUT_MS: ${envValue("REQUEST_TIMEOUT_MS")}`,
        `- RETRY_BASE_MS: ${envValue("RETRY_BASE_MS")}`,
        `- RETRY_CAP_MS: ${envValue("RETRY_CAP_MS")}`,
        `- MAX_ATTEMPTS: ${envValue("MAX_ATTEMPTS")}`,
        `- REAPER_INTERVAL_MS: ${envValue("REAPER_INTERVAL_MS")}`,
        "",
        "## Reproduce",
        "",
        "```sh",
        reproduce,
        "```",
        "",
        "## Results",
        "",
        "| Workers | Receiver delay (ms) | Throughput (deliveries/s) | p50 (ms) | p95 (ms) | Max (ms) |",
        "| ---: | ---: | ---: | ---: | ---: | ---: |",
        ...results.map(
            (result) =>
                `| ${result.workers} | ${result.delay} | ${result.throughput} | ${result.p50} | ${result.p95} | ${result.maxMs} |`,
        ),
        "",
        "All correctness checks passed: every delivery was delivered exactly once, no deliveries were left pending/in-flight/failed, and the receiver saw N requests.",
        "",
        "Local receiver, single machine, no network latency; not a production claim.",
        "",
    ];

    return lines.join("\n");
}

async function main(options: Options): Promise<void> {
    const startedAt = new Date();

    console.log(
        `Benchmark: N=${options.n}, workers=${options.workers.join(",")}, delay=${options.delays.join(",")}ms`,
    );
    console.log(
        `Using database ${BENCH_DB} on ${envValue("DB_HOST")}:${envValue("DB_PORT")}`,
    );

    await ensureBenchDatabase();

    // These imports must stay dynamic: pool/config read process.env when they are
    // imported, and .env.bench has already been loaded by this point.
    const { runMigrations } = await import("../src/db/migrate.js");
    const { pool } = await import("../src/db/pool.js");

    let receiver: Receiver | undefined;

    try {
        await runMigrations();

        const versionResult = await pool.query<{ version: string }>(
            "SELECT version() AS version",
        );
        const postgresVersion = versionResult.rows[0]?.version ?? "unknown";

        receiver = await startReceiver();

        const results: Result[] = [];
        for (const workerCount of options.workers) {
            for (const delay of options.delays) {
                console.log(
                    `\nRunning workers=${workerCount}, delay=${delay}ms, N=${options.n}...`,
                );
                const result = await runCombo(
                    pool,
                    receiver,
                    options.n,
                    workerCount,
                    delay,
                );
                results.push(result);
                console.log(
                    `  ${result.throughput} deliveries/s, p50=${result.p50}ms, p95=${result.p95}ms, max=${result.maxMs}ms`,
                );
            }
        }

        console.log("\nResults:");
        console.table(
            results.map((result) => ({
                workers: result.workers,
                delay_ms: result.delay,
                throughput_per_s: result.throughput,
                p50_ms: result.p50,
                p95_ms: result.p95,
                max_ms: result.maxMs,
            })),
        );
        console.log("All correctness checks passed.");

        const markdown = buildMarkdown(options, results, postgresVersion, startedAt);
        mkdirSync(path.dirname(options.out), { recursive: true });
        writeFileSync(options.out, markdown, "utf8");
        console.log(`Wrote ${options.out}`);
    } finally {
        if (receiver) {
            await stopReceiver(receiver);
        }
        await pool.end();
    }
}

// Parse arguments first so --help works even before .env.bench exists.
const options = parseArgsSafe(process.argv.slice(2));

const envResult = dotenv.config({
    path: path.resolve(".env.bench"),
    override: true,
});

if (envResult.error) {
    console.error("Could not load .env.bench.");
    console.error("Copy .env.bench.example to .env.bench and try again.");
    console.error(envResult.error.message);
    process.exit(1);
}

if (process.env.DB_NAME !== BENCH_DB) {
    console.error(
        `Refusing to run: .env.bench must set DB_NAME=${BENCH_DB} (got ${process.env.DB_NAME ?? "<unset>"}).`,
    );
    process.exit(1);
}

// Pin the database name so this process cannot accidentally use dev/test.
process.env.DB_NAME = BENCH_DB;

main(options).catch((error) => {
    console.error("\nBenchmark failed:");
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
