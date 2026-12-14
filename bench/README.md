# onesub benchmarks

[k6](https://k6.io) load tests for the HTTP surface. Used to:

- catch performance regressions in CI (the "bench" workflow runs both
  scripts against an in-memory configuration and uploads the summary)
- compare backends — Postgres vs Redis vs in-memory store under the same
  workload

## Scripts

| File | Path | Notes |
|------|------|-------|
| [status.k6.js](status.k6.js) | `GET /onesub/status?userId=` | Read-heavy; SubscriptionStore.getByUserId |
| [webhook.k6.js](webhook.k6.js) | `POST /onesub/webhook/google` | Write-heavy; persists state on every call |

## Running locally

```bash
# Boot the example server (in-memory, no Redis/Postgres)
cd examples/server
docker compose up -d
cd ../..

# Run the read benchmark — 50 VUs for 30s
k6 run -e BASE_URL=http://localhost:4100 bench/status.k6.js

# Run the write benchmark — 20 VUs for 30s
k6 run -e BASE_URL=http://localhost:4100 bench/webhook.k6.js
```

## Comparing backends

To compare in-memory vs Redis vs Postgres latency:

```bash
# In-memory (default)
docker compose down -v
docker compose up -d
k6 run -e BASE_URL=http://localhost:4100 bench/status.k6.js

# Postgres
docker compose down
DATABASE_URL=postgresql://onesub:onesub@db:5432/onesub docker compose up -d
k6 run -e BASE_URL=http://localhost:4100 bench/status.k6.js

# Redis
docker compose down
REDIS_URL=redis://redis:6379 docker compose up -d
k6 run -e BASE_URL=http://localhost:4100 bench/status.k6.js
```

## Thresholds

The shipped scripts fail the run if:

- Status: p95 > 100ms or p99 > 300ms
- Webhook: p95 > 200ms or p99 > 500ms
- Either: error rate > 1%

These targets are calibrated against in-memory; raise them locally when
benchmarking Postgres at scale (network round-trip dominates).

## Real store checks

Use **empty disposable instances** bound to `127.0.0.1`. The recovery worker leases
and removes queued jobs and the load generator leaves test records behind. Never
use a tunnel to a shared database. Set `ONESUB_BENCH_POSTGRES` and
`ONESUB_BENCH_REDIS` to the respective connection URLs. Use durable PostgreSQL
settings and Redis AOF with `appendfsync always` and `noeviction` for the crash test.
Build the checkout first with `npm run build`.

1. Run `node bench/recovery.mjs prepare trial1`. This leaves one leased job and
   one pending job per database. Only one of 16 simultaneous leases may succeed.
2. Interrupt and restart only the disposable instances, keeping their data directories.
3. Run `node bench/recovery.mjs verify trial1` with the same ID. Allow the two-minute
   lease to expire. The worker uses synthetic Google HTTP responses. Verification
   checks both operations, purchase replay and retained ownership.
4. Run `node bench/real-stores.mjs redis` and `node bench/real-stores.mjs postgres`
   separately. Append `race` to run just the concurrency checks.

Each run uses two loopback Node processes sharing a store. Ten rounds of 64
requests test same-owner replay, competing owners and non-consumable uniqueness.
The load phases run for `BENCH_SECONDS` each (default 30). This Node client uses
closed-loop concurrency with no think time. It reports completed requests per
second and end-to-end milliseconds including response parsing. Compare the
percentiles with the k6 targets as a guide. Client and server share the host.

The read phase uses 1,000 active subscriptions. Purchase validation uses distinct
mock Google receipts. Synthetic on-hold webhooks update existing subscriptions.
The driver compares purchase counts and last event timestamps with storage after
the run. Neither live store validation nor external network latency is measured.

To measure only the webhook phase, run `node bench/real-stores.mjs postgres webhook`.
This seeds 1,000 subscriptions, warms the read path, sends notifications at
concurrency 20 and verifies the final snapshots. Use a fresh local database
for each run. Set `ONESUB_BENCH_TENANT=alpha` with the corresponding
[tenant login](../docs/TENANCY.md) for isolated mode. The isolated PostgreSQL
benchmark includes process-local event deduplication. Legacy mode has no
event store. Compare the same mode across builds to measure code changes.

To repeat reads at concurrency 5, 20 and 50 against the same users after the
webhooks, use `node bench/real-stores.mjs postgres reads RUN_ID` with the
printed run UUID. Substitute `redis` and its UUID for the other backend.

Set `BENCH_PG_TIMING=1` on both runs to record pool acquisition (`wait`) and
query round-trip (`sql`) percentiles in milliseconds. Only benchmark workers
instrument pg callbacks and promises. Connection acquisition includes new connections.
Query timing includes network, decoding and event-loop delays. Use EXPLAIN
ANALYZE separately for database execution time. Counts are per database call,
so batching can reduce them below the number of HTTP requests. Run comparisons
with fresh databases and the same load parameters.

With timing enabled, `loopMsByWorker` reports each HTTP worker's event-loop
delay percentiles in milliseconds at 10 ms resolution. It includes the sampling
interval. Run `node bench/real-stores.mjs postgres load` to compare throughput
without warming the pool with the race suite. Run `race` separately to check
correctness. The current build shares one pool per process. Older builds that
only take connection strings open a pool per store. Do not run different load
tests or the unit suite concurrently on the same host.

For PostgreSQL-only recovery, append `postgres` to both recovery commands.
Use the same disposable database and trial ID before and after the restart.
