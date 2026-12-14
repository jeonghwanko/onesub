# Configuration Reference

This guide explains the configuration surfaces shared by the server, React Native SDK, CLI template,
dashboard, and multi-app runtime. TypeScript types remain the source of truth in
`packages/shared/src/types.ts` and `packages/server/src/index.ts`.

## Server Configuration Layers

`createOneSubMiddleware()` accepts `OneSubMiddlewareConfig`, which extends `OneSubServerConfig` with
pluggable storage, cache, idempotency, and queue components.

```ts
import {
  createOneSubMiddleware,
  PostgresSubscriptionStore,
  PostgresPurchaseStore,
} from '@onesub/server';

const databaseUrl = process.env.DATABASE_URL!;

app.use(createOneSubMiddleware({
  apple: { bundleId: 'com.example.app' },
  google: {
    packageName: 'com.example.app',
    serviceAccountKey: process.env.GOOGLE_SERVICE_ACCOUNT_KEY,
  },
  database: { url: databaseUrl },
  store: new PostgresSubscriptionStore(databaseUrl),
  purchaseStore: new PostgresPurchaseStore(databaseUrl),
  adminSecret: process.env.ADMIN_SECRET,
}));
```

Important: `database.url` does not construct or select a store, and is optional and deprecated since
0.28.0. Pass `store` and `purchaseStore` explicitly. Without them, middleware uses in-memory stores
even when `database.url` is populated. (The package's own `npm start` / `node dist/index.js`
entrypoint is the exception: it builds Postgres stores from `DATABASE_URL`.)

### Startup validation

`createOneSubMiddleware` checks the config before mounting anything, and throws with every problem
listed when one cannot work:
- a `defaultAppId` that names no app
- an empty `apple.bundleId`
- a `productReceiptMaxAgeHours` that is not positive (`Infinity`, which switches the age check off, is allowed)
- a negative `metricsCacheTtlSeconds`
- an unknown `refundPolicy`

Settings that only disable a feature, or are ambiguous but deterministic, log a warning instead:
- a `google.serviceAccountKey` that is not key JSON with `client_email` and `private_key` (a common slip
  is passing the file path). Google validation then fails; Apple is unaffected
- Apple `keyId` / `issuerId` / `privateKey` only partly set
- only one of `offerKeyId` / `offerPrivateKey`
- one bundle ID or package name on two apps, or one `id` listed twice — the first listed wins

An empty `serviceAccountKey` string counts as unset.

## Top-Level Server Options

| Option | Required | Default/activation | Purpose |
|---|---|---|---|
| `database.url` | No (deprecated) | Not read | Kept for compatibility. Construct durable stores and pass `store` / `purchaseStore` |
| `apple` | One provider normally | Disabled | Apple validation and webhooks for the default app |
| `google` | One provider normally | Disabled | Google validation and RTDN for the default app |
| `apps` | No | Single-app mode | Credentials for multiple isolated applications |
| `defaultAppId` | No | Top-level app or only configured app | Fallback app when a request cannot identify one |
| `adminSecret` | No | Admin/metrics routes not mounted | Protects admin, customer, metrics, sync, and dead-letter routes |
| `metricsCacheTtlSeconds` | No | `30` | How long a `/onesub/metrics/*` aggregate may be reused; `0` disables |
| `entitlements` | No | Entitlement routes not mounted | Maps stable entitlement IDs to product IDs |
| `refundPolicy` | No | `immediate` | Subscription refund access policy |
| `logger` | No | `console` | `{ info, warn, error }` server log sink; receives one pre-formatted string per log |
| `webhookSecret` | No | No current Apple/Google enforcement | Legacy/reserved field; do not use it as webhook authentication |

Apple uses signed JWS payloads. Google push authentication is configured with `pushAudience` and
`pushServiceAccountEmail` rather than `webhookSecret`.

## Apple Options

| Option | Required | Purpose |
|---|---|---|
| `bundleId` | Yes when Apple is enabled | Expected bundle ID and multi-app identity |
| `sharedSecret` | No for StoreKit 2 JWS | Legacy shared secret compatibility |
| `keyId`, `issuerId`, `privateKey` | For App Store Server API calls | Status recovery, transaction history, consumption response, admin sync |
| `offerKeyId`, `offerPrivateKey` | For promotional offers | Mounts `/onesub/apple/offer-signature`; use the separate subscription-offer key |
| `productReceiptMaxAgeHours` | No | One-time receipt maximum age; default 72 hours |
| `consumptionInfoProvider` | No | Supplies Apple's consumable refund-review response |
| `mockMode` | Development only | Bypasses Apple calls and accepts deterministic mock receipt scenarios |
| `skipJwsVerification` | Development only | Skips Apple JWS verification; never enable in production |

`mockMode` and `skipJwsVerification` are both rejected when `NODE_ENV=production`, at the top level
and on every `apps[]` entry: `createOneSubMiddleware` throws at startup.

## Google Options

| Option | Required | Purpose |
|---|---|---|
| `packageName` | Yes when Google is enabled | Play application ID and multi-app identity |
| `serviceAccountKey` | For Play API validation/actions | JSON string containing the service-account key |
| `pushAudience` | Yes in production | Expected OIDC `aud`, normally the public webhook URL |
| `pushServiceAccountEmail` | Strongly recommended with `pushAudience` | Restricts push tokens to the configured service account email |
| `allowUnauthenticatedWebhook` | No | Run the RTDN webhook unauthenticated in production on purpose — only with upstream authentication |
| `productReceiptMaxAgeHours` | No | One-time receipt maximum age; default 72 hours |
| `onPriceChangeConfirmed` | No | Fire-and-forget host callback for confirmed subscription price changes |
| `mockMode` | Development only | Uses deterministic mock validation without Play API calls |

With `pushAudience` omitted, `POST /onesub/webhook/google` cannot attribute a request to Google and
answers **401** when `NODE_ENV=production`. Outside production it still accepts unauthenticated
requests, so local and CI setups need no Pub/Sub credentials.

Set `allowUnauthenticatedWebhook: true` only when something in front of the server already
authenticates the request — Cloud Run with IAM, a VPC-internal ingress, mTLS at a proxy. It is not a
way to postpone configuring `pushAudience`: with neither set, an RTDN is accepted from anyone who can
reach the endpoint, and a caller who knows a `purchaseToken` or `orderId` can cancel a subscription or
delete a one-time purchase. Those values are not secrets — for a Google subscription the purchase
token *is* the record's `originalTransactionId`. See [SECURITY.md](./SECURITY.md) → *Webhook
Endpoints*.

## Multi-App Configuration

```ts
app.use(createOneSubMiddleware({
  database: { url: databaseUrl },
  apps: [
    {
      id: 'coffee',
      apple: { bundleId: 'gg.pryzm.coffee' },
      google: { packageName: 'gg.pryzm.coffee', serviceAccountKey: coffeeGoogleKey },
    },
    {
      id: 'penguinrun',
      apple: { bundleId: 'gg.pryzm.penguinrun' },
      google: { packageName: 'gg.pryzm.penguinrun', serviceAccountKey: penguinGoogleKey },
    },
  ],
  defaultAppId: 'coffee',
  store,
  purchaseStore,
}));
```

Resolution order is explicit request `appId`, Apple receipt bundle ID, then the configured default.
An `appId` may also equal a configured bundle ID or package name. Unknown explicit IDs fail closed.
Google purchase tokens do not contain a package name, so a non-default Google validation request
must send `appId`.

For Google RTDN webhooks, configure one unique Play package per app. Once
any package is configured, notifications must name exactly one configured
Play package. Client aliases and Apple bundle IDs do not substitute for it.
An app with its own `pushAudience` requires its own audience and configured
service account, even when other apps share the endpoint. Apps without an
audience inherit the endpoint's shared authentication policy. Configure both
fields per app when publishers must be isolated. Workers recheck package
membership before processing queued events. Review failed jobs after removing
an app. For independent data and admin scopes, use
[isolated tenant middleware](TENANCY.md) instead of the shared registry.

### TenantOptions

`createTenantMiddleware` accepts required `apps` and optional `globalAdminSecret`,
`redis`, `queue` (BullMQ options with an automatically assigned queue name)
and `logger`. Each tenant specifies `id`, `apiKey`, `adminSecret`, at least
one of `apple` or `google`, and `storage`. Choose `{ kind: 'postgres', url, pool }`
with optional pool limits, `{ kind: 'redis' }` with the outer client, or
`{ kind: 'memory' }` in development. Per-tenant `entitlements` and
`refundPolicy` use the normal server options. No default tenant is selected.
Each tenant can set `onPurchaseReversal` to record full one-time refunds
before deletion. See [delivery and retry semantics](TENANCY.md#trust-boundaries).

The Unity client sends `Application.identifier` as `appId`. The Godot addon sends its `app_id`
option as `appId` (see [the Godot guide](GODOT-INTEGRATION.md)). The React Native provider sends
`config.appId` when it is set (see [the SDK README](../packages/sdk/README.md)); set it for any
non-default Google app.

## Middleware Infrastructure Options

| Option | Default | Production choices |
|---|---|---|
| `store` | `InMemorySubscriptionStore` | `PostgresSubscriptionStore`, `RedisSubscriptionStore`, or custom |
| `purchaseStore` | `InMemoryPurchaseStore` | `PostgresPurchaseStore`, `RedisPurchaseStore`, or custom |
| `cache` | Process-local in-memory cache | `RedisCacheAdapter` for shared Apple JWT/Google OAuth tokens |
| `webhookEventStore` | None | `RedisWebhookEventStore` for atomic multi-node deduplication |
| `webhookQueue` | Inline/synchronous behavior | `BullMQWebhookQueue` for durable retries and dead letters |

`CacheWebhookEventStore` works with any cache but uses a non-atomic get/set sequence. Prefer
`RedisWebhookEventStore` for concurrent production delivery because it uses Redis `SET NX`.

## Entitlements and Refunds

```ts
entitlements: {
  premium: { productIds: ['pro_monthly', 'pro_yearly', 'lifetime_pass'] },
  adFree: { productIds: ['remove_ads'] },
},
refundPolicy: 'immediate', // or 'until_expiry'
```

An entitlement is active when any mapped product is backed by an active/grace-period subscription
that has not expired, or by a non-consumable purchase. Consumables do not grant ongoing entitlement.
`until_expiry` applies only to subscription refunds; one-time purchase refunds revoke immediately.

## React Native SDK Configuration

```tsx
<OneSubProvider
  config={{
    serverUrl: 'https://api.example.com',
    productId: 'pro_monthly',
    appleProductId: 'ios_pro_monthly',
    googleProductId: 'android_pro_monthly',
    debug: __DEV__,
  }}
  userId={user.id}
  accountToken={user.purchaseBindingId}
>
  <App />
</OneSubProvider>
```

| Option/prop | Required | Notes |
|---|---|---|
| `config.serverUrl` | Yes | Base URL before `/onesub/*`; trailing slash is normalized |
| `config.productId` | Yes | Default subscription product ID |
| `config.appleProductId` | No | Overrides the default product on iOS |
| `config.googleProductId` | No | Overrides the default product on Android |
| `config.consumableProductIds` | Yes, if you sell consumables | Every consumable product ID. Orphan replays (app died between payment and validation) have no in-flight call to read the type from; without this list they resolve to `non_consumable`, which records the wrong type on the server and acknowledges instead of consuming — on Android that blocks repurchase permanently. An explicit `purchaseProduct(id, type)` always wins over this list. |
| `config.mockMode` | Development only | Returns synthetic SDK success without native IAP or server calls |
| `config.debug` | No | Verbose purchase-flow logs |
| `config.logger` | No | SDK `{ info, warn, error }` sink |
| `userId` | Yes | Host account identity sent to the server |
| `accountToken` | No, recommended | Must be the same stable identity as `userId`; UUID on Apple, at most 64 chars on Android |

Do not place store private keys, service-account JSON, database URLs, or `adminSecret` in the mobile
configuration.

## Environment Variables Used by Repository Entrypoints

The library accepts configuration objects; environment-variable names are conventions used by the
included CLI template, standalone server entrypoint, examples, dashboard, and E2E scripts.

| Variable | Consumer | Purpose |
|---|---|---|
| `APPLE_BUNDLE_ID`, `APPLE_SHARED_SECRET` | CLI/example/standalone server | Default Apple app |
| `APPLE_KEY_ID`, `APPLE_ISSUER_ID`, `APPLE_PRIVATE_KEY` | Example/standalone/E2E | App Store Server API credentials |
| `GOOGLE_PACKAGE_NAME`, `GOOGLE_SERVICE_ACCOUNT_KEY` | CLI/example/standalone/E2E | Default Google app and Play API credential |
| `GOOGLE_PUSH_AUDIENCE` | CLI-generated server | Pub/Sub OIDC audience |
| `DATABASE_URL` | CLI/example | PostgreSQL connection selected by host code |
| `REDIS_URL` | Example server | Redis stores, cache, idempotency, and BullMQ |
| `ADMIN_SECRET` | CLI/example | Admin and metrics authentication |
| `PORT` | CLI/example/standalone | HTTP port; default 4100 |
| `ONESUB_SERVER_URL` | Dashboard | Upstream OneSub server base URL |
| `NODE_ENV` | Server/dashboard | Production mock guard and secure dashboard cookie |

See [`TESTING.md`](TESTING.md) for E2E-only variables. Keep multiline PEM and JSON values intact
when loading them from a secret manager.

## Google acknowledgement worker

`OneSubMiddlewareConfig.googleAcknowledgements` accepts a `GoogleAcknowledgements`
instance from `@onesub/server`. Omit it to keep immediate best-effort Google Play
acknowledgement and consumption. Enabling it requires two outbox-capable stores.
See the [middleware example](../packages/server/README.md#durable-google-acknowledgement-and-consumption)
and [deployment requirements](DEPLOYMENT.md#google-acknowledgement-recovery).
