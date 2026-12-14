# Running onesub on Postgres

This guide covers production operation of the Postgres-backed stores
(`PostgresSubscriptionStore`, `PostgresPurchaseStore`).

## Schema

`initSchema()` creates the tables and indexes from
[packages/server/sql/schema.sql](../packages/server/sql/schema.sql). DDL is
idempotent (every `CREATE` uses `IF NOT EXISTS`), so it's safe to call on
every boot.

For environments where DBAs gate DDL, run the SQL file manually instead:

```bash
psql $DATABASE_URL -f packages/server/sql/schema.sql
```

## Indexes

All shipped indexes:

| Table                  | Index                                       | Used by                                  |
|------------------------|---------------------------------------------|------------------------------------------|
| onesub_subscriptions   | `idx_onesub_subscriptions_user_id (user_id, updated_at DESC)` | `getByUserId`, `getAllByUserId`        |
| onesub_subscriptions   | `idx_onesub_subscriptions_status_updated (status, updated_at DESC)` | `listFiltered` with `status` filter |
| onesub_subscriptions   | `idx_onesub_subscriptions_platform_updated (platform, updated_at DESC)` | `listFiltered` with `platform` filter |
| onesub_subscriptions   | `idx_onesub_subscriptions_product (product_id, updated_at DESC)` | `listFiltered` with `productId` filter |
| onesub_purchases       | `idx_onesub_purchases_user_id (user_id, purchased_at DESC)` | `getPurchasesByUserId`                |
| onesub_purchases       | `idx_onesub_purchases_user_product (user_id, product_id)` | `hasPurchased`, `deletePurchases`     |
| onesub_purchases       | `idx_onesub_purchases_non_consumable (user_id, product_id) WHERE type = 'non_consumable'` | enforces single non-consumable per user/product |

The dashboard's filtered list uses `updated_at DESC` ordering across every
filter combination — partial indexes per filter column keep the planner from
falling back to a sort on the full table once row counts climb.

## Sizing & vacuum

Subscription rows are upserted on every webhook (`updated_at` rewrites). On
a busy product expect `pg_stat_user_tables.n_dead_tup` to grow steadily;
let autovacuum run.

For tables exceeding ~1M rows consider:

```sql
ALTER TABLE onesub_subscriptions SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE onesub_purchases     SET (autovacuum_vacuum_scale_factor = 0.05);
```

This trims the bloat threshold from the default 20% to 5%, which keeps
`updated_at DESC` index scans on the hot path fast.

## Connection pool

The standalone server shares one lazy pool between subscription and purchase
stores. For middleware, pass the same `PostgresPool` instance to both stores.
Passing a connection string still creates an independent pool per store.

```js
import { PostgresPool, PostgresSubscriptionStore, PostgresPurchaseStore } from '@onesub/server';

const pool = new PostgresPool(process.env.DATABASE_URL, {
  max: 4,
  maxWaiting: 128,
  connectionTimeoutMillis: 5000,
});
const store = new PostgresSubscriptionStore(pool);
const purchaseStore = new PostgresPurchaseStore(pool);
await Promise.all([store.initSchema(), purchaseStore.initSchema()]);
// On shutdown, drain HTTP and job workers first, then await pool.close().
```

The example shows defaults. All options take positive integers. Budget connections
across processes, replicas and independent pools. Each injected pool is owned by
its creator. Calling either store's `close()` leaves that pool open.
The acquisition timeout includes new connections and queue waits. The optional
`statementTimeoutMillis` sets a server-side statement timeout for compatible
PostgreSQL endpoints. Leave it unset on proxies that disallow startup parameters.
When the queue fills, new queries reject through the existing store error path.
Treat a failed lookup as unknown. Retry with backoff and preserve transaction IDs.

## Read replicas

Reads dominate the workload (status checks, dashboard queries). To route
those to a replica without forking the store:

```js
const writeStore = new PostgresSubscriptionStore(process.env.DATABASE_URL_PRIMARY);
const readStore  = new PostgresSubscriptionStore(process.env.DATABASE_URL_REPLICA);

// Use readStore for the status route by passing it via createStatusRouter
// directly; route writes (validate, webhooks) through writeStore.
```

## Backups

Every record is reconstructable from Apple's App Store Server API and
Google Play Developer API given the original transaction id, so a 24-hour
PITR window is usually enough. Critical to back up:

- `onesub_purchases` — non-consumable ownership, can't be recovered without
  the original platform receipt
- `onesub_subscriptions` — convenience store; can be rebuilt from webhooks
  + `fetchAppleSubscriptionStatus` / Google Play API

## Migrating to Postgres from in-memory

The in-memory store is process-local, so no migration is required — just
deploy with `DATABASE_URL` set. Existing subscriptions will reappear when
their next webhook fires (Apple sends `RENEWAL` at every cycle; Google
delivers RTDN on every state change). For users without a recent webhook,
trigger a forced refresh by calling `fetchAppleSubscriptionStatus()` /
the Google purchases API once per active subscriber during the migration
window.

## Concurrent subscription reads

Within a single store instance, concurrent `getAllByUserId`, `getStatusCandidates`
and `getByTransactionId` calls are grouped separately by lookup key. Each batch
contains at most 64 requests. Overlapping status queries use a 1 ms batching
timer. Isolated reads flush on the next event-loop turn. Results stay ordered
by latest update within a user and each caller receives independent objects.
There is no cross-request result cache. This also reduces lookup queries when
Google webhooks arrive together. See [benchmarking](../bench/README.md#real-store-checks)
for pool and query timing.

Singleton lookups use equality. Multi-key reads use a parameterized array.
Status reads retain the newest row, potential grants and replacement links before
converting rows. SQL still returns the complete history. Expiry and grace are
evaluated by the same shared rule as other stores.

For timestamped Google status notifications without a live Play re-fetch,
PostgreSQL can update only status and event time in one guarded statement.
Missing or older events, legacy schemas, revocations, price hooks and live
provider reads retain the reconciliation path. Other stores can omit both
optional methods and continue using the full read and save flow.

## Google Play outbox

Both stores' `initSchema()` methods create `onesub_google_jobs`. The indexed
`available_at` column controls retries. A data-modifying CTE inserts a job from
the rows returned by the grant statement. Workers lease one due job using
`FOR UPDATE SKIP LOCKED` on the primary. See [operations](DEPLOYMENT.md#google-acknowledgement-recovery).
