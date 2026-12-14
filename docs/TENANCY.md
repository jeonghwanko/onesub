# Independent apps on one OneSub deployment

Use `createTenantMiddleware` for independent products. The legacy
`createOneSubMiddleware({ apps })` registry intentionally shares users,
purchases and admin scope. Switching factories requires an explicit rollout.

## Server setup

Install the optional driver for your backend. Create separate high-entropy
credentials with `generateTenantKey()` once per API key and admin secret.
Persist them in a secret manager, never in a client, repository, URL or log.
Rotate through a coordinated backend rollout. The optional global admin
secret must be distinct from all other keys.

```ts
import express from 'express';
import { createTenantMiddleware } from '@onesub/server';

const service = await createTenantMiddleware({
  globalAdminSecret: process.env.ONESUB_OPS_SECRET,
  apps: [
    {
      id: 'alpha',
      apiKey: process.env.ALPHA_SERVER_KEY!,
      adminSecret: process.env.ALPHA_ADMIN_SECRET!,
      apple: { bundleId: 'com.example.alpha' },
      storage: { kind: 'postgres', url: process.env.ALPHA_DB_URL!, pool: { max: 2 } },
    },
    {
      id: 'beta',
      apiKey: process.env.BETA_SERVER_KEY!,
      adminSecret: process.env.BETA_ADMIN_SECRET!,
      google: {
        packageName: 'com.example.beta',
        serviceAccountKey: process.env.BETA_GOOGLE_JSON!,
        pushAudience: 'https://billing.example.com/apps/beta/onesub/webhook/google',
        pushServiceAccountEmail: 'push@example.invalid',
      },
      storage: { kind: 'postgres', url: process.env.BETA_DB_URL!, pool: { max: 2 } },
    },
  ],
});
const server = express();
server.use('/apps', service.router);
```

Serve over TLS. Drain HTTP traffic before awaiting `service.close()`. The
host closes any supplied Redis clients afterwards. Mount on a dedicated
prefix and remove legacy access to migrated data. Do not mount a second
unprotected copy of the routes. Use a shared, operator-controlled logger.

## Trust boundaries

An optional per-tenant `onPurchaseReversal({ platform, transactionId })`
callback runs before deleting a one-time purchase on Apple refund/revoke or
Google full void. It also runs for an unknown order so an early refund can
block a delayed grant. Use a tenant-specific authenticated destination, a
bounded timeout and a durable idempotency key per platform and transaction.
Throw on delivery failure to retry the webhook or queued job. Reconcile
partial Google refunds separately. With this hook enabled, a partial refund
logs a warning and retains the order for reconciliation. Subscription policy
and tenants without the hook are unchanged.

- The backend selects a fixed tenant from trusted configuration. It calls
  `/apps/alpha/onesub/status?userId=...` with `X-OneSub-Api-Key`. The app
  secret authenticates the backend, which must bind user IDs to authenticated
  sessions, restrict account transfers and strip client-supplied credentials.
  The key authorizes all ordinary users of that tenant.
- Existing React Native, Unity and Godot clients can keep their request format.
  Route them through their own authenticated backend. The backend forwards only
  approved routes and injects its key. A body or query `appId` and
  `X-OneSub-App-Id` must agree with the selected ID, bundle or package when
  supplied. The trusted path permits older clients to omit the hint.
- Admin and metrics requests use `X-Admin-Secret`. A tenant secret authorizes
  one tenant. An optional global secret authorizes one selected tenant per
  request. Offer signing also requires the tenant's `X-Onesub-Offer-Secret`.
- Point Apple and Google at the exact per-app webhook paths. They use store
  verification without the server API key. Require unique bundle and package
  mappings and a distinct Google audience/service-account pair per publisher.
  Treat tenant IDs as permanent. Never reuse one for a different app.
  Bundle and package checks precede delivery tracking, so a rejected app
  cannot consume another delivery's retry ID. Google refunds require a
  recognized product and refund type, a purchase token and, for one-time
  purchases, an order ID. Invalid refunds return HTTP 400 at ingress.
  Previously queued malformed refunds fail before changing stored purchases.
- Redis storage uses `storage: { kind: 'redis' }` plus `redis` in the outer
  options. Every data key, Lua index, lease and event key has a
  `tenant:<id>:` prefix. Supply the same Redis instance across replicas for
  shared event deduplication, including with PostgreSQL. Without it event
  deduplication is process-local. Memory storage is for development only.
- Set `queue: { connection }` with BullMQ installed for asynchronous handling.
  Queue names are `onesub-tenant-<id>` with independent retries and dead letters.
  Otherwise notifications run inline. A dedicated Google approval worker uses
  the tenant outbox for durable non-mock Google configurations. Provider caches,
  purchase locks, sandbox overrides and metrics are scoped to the tenant.
  Use a separate Redis database or deployment per environment. Redis key
  prefixes protect application routing, not arbitrary access to Redis itself.

## Cutover checklist

1. Provision empty targets as described in [PostgreSQL operations](POSTGRES.md).
   Keep existing SDK endpoints behind the authenticated backend. Deploy the new
   middleware with the external route disabled. Do not start two workers for
   the same legacy queue.
2. Inventory ownership and take a restorable backup. If several apps already
   share records, reconcile them from verified store and account records.
   Quarantine unknown owners. Never assign all records to the default app.
3. For a confirmed single-app PostgreSQL source, keep reads on the old service.
   Buffer new mutations and webhook deliveries durably at the gateway, drain
   in-flight requests and jobs, then stop old writers. On a dedicated migration
   connection set both `onesub.migrate_to` and `onesub.confirm_single_app` to
   the verified ID and run [migrate-single-app.sql](../packages/server/sql/migrate-single-app.sql)
   with stop-on-error. The script copies subscriptions and purchases in one
   transaction, requires an empty target and leaves the old tables intact.
   The confirmation is an operator assertion, not ownership discovery.
   Without durable buffering schedule a write maintenance window.
4. For existing Redis data, drain queues and approval jobs first. Export only
   verified records, rebuild the scoped indexes via the target stores and
   reconcile purchase IDs and subscription timestamps. Do not blindly rename
   a shared keyspace. Drain or reconcile replayable events before switching.
5. Compare row counts, owners, expiry, active flags, refunds and non-consumable
   uniqueness. Test wrong keys, duplicate events and a second app with the same
   identifiers. Switch reads, writes and provider callbacks together, then
   replay buffered operations in order. Before the first new write rollback
   can restore the old routing. After that reconcile the delta before rollback.

## Verification

Run `npm test -- packages/server/src/__tests__/tenants.test.ts`. The CI workflow
provisions disposable PostgreSQL databases for `ONESUB_TEST_TENANT_A` and
`ONESUB_TEST_TENANT_B` (logins for alpha and beta) and a separate empty
`ONESUB_TEST_MIGRATION` with owner privileges. Use `ONESUB_TEST_REDIS` for a
disposable Redis instance. Never use production URLs. For the existing
[benchmarks](../bench/real-stores.mjs) set `ONESUB_BENCH_TENANT=alpha`
and use the corresponding PostgreSQL role. Leave it unset for legacy runs.
