# Webhook delivery benchmark

- Date: 2026-11-30T20:50:19.239Z
- Node: v26.13.1
- PostgreSQL: PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit
- CPU: Intel(R) Core(TM) Ultra 5 225H
- Logical cores: 14
- RAM: 15.1 GiB
- Deliveries per run (N): 2000

## Configuration

- Workers: 1, 3, 5
- Receiver delays (ms): 0, 50
- Database: webhooks_bench on localhost:5433
- LEASE_SECONDS: 60
- POLL_INTERVAL_MS: 100
- REQUEST_TIMEOUT_MS: 10000
- RETRY_BASE_MS: 100
- RETRY_CAP_MS: 2000
- MAX_ATTEMPTS: 8
- REAPER_INTERVAL_MS: 10000

## Reproduce

```sh
npm run bench -- --n=2000
```

## Results

| Workers | Receiver delay (ms) | Throughput (deliveries/s) | p50 (ms) | p95 (ms) | Max (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0 | 31.49 | 30684.3 | 59652.02 | 63359.01 |
| 1 | 50 | 10.96 | 91825.43 | 173360.28 | 182343.97 |
| 3 | 0 | 61.3 | 15944.54 | 30891.68 | 32532.15 |
| 3 | 50 | 30.96 | 32590.4 | 61298.46 | 64447.33 |
| 5 | 0 | 89.66 | 11366.82 | 21030.72 | 22107.35 |
| 5 | 50 | 48.38 | 20803.47 | 39173.87 | 41224.26 |

All correctness checks passed: every delivery was delivered exactly once, no deliveries were left pending/in-flight/failed, and the receiver saw N requests.

Local receiver, single machine, no network latency; not a production claim.
