# @onesub/shared

## 0.18.0

### Minor Changes

- b2a7255: Expose the optional isolated tenant purchase reversal contract.

### Patch Changes

- 2e56ddd: Point the package homepage to https://onesub.oddbout.com/.

## 0.17.0

### Minor Changes

- d3da1dc: Answer failures with the status that says whose fault it is, and close two production gaps. See docs/MIGRATION.md (0.27.x → 0.28.0).
  - `mockMode` / `skipJwsVerification` are refused at startup under `NODE_ENV=production`, on the top-level config and on every `apps[]` entry. Before, a per-app `mockMode` bypassed the guard.
  - A Google Play outage (5xx, 429, timeout, refused credentials) is `503 PROVIDER_UNAVAILABLE` (new error code) instead of `422 RECEIPT_VALIDATION_FAILED`. The exported `validateGoogleReceipt` still returns `null` in that case (unchanged contract); `ProviderUnavailableError` is exported for hosts that want the distinction.
  - Re-posting an Apple transaction signed before a refund no longer re-activates the canceled subscription.
  - A concurrently claimed purchase is 409, not 500. Admin reset/transfer/grant report store failures as `STORE_ERROR`.
  - `/onesub/*` routes answer malformed or oversized JSON with the JSON error body instead of Express's HTML page; other errors still reach the host's error handler. `createOneSubServer` answers them with a JSON 500.
  - Apple summary notifications no longer crash the webhook.
  - `BullMQWebhookQueue` job ids no longer contain `:`, which BullMQ 5 rejected on every enqueue.
  - Concurrent duplicate `/onesub/purchase/validate` requests for one transaction no longer both answer `action: "new"` (a consumable granted twice); within a process the second answers `restored`.
  - A rejected Google service-account key (OAuth `400 invalid_grant`) answers 503 `PROVIDER_UNAVAILABLE` instead of a final 422. A failed store lookup in `/validate` no longer drops the save. A request waiting behind a hung purchase claim proceeds after 30 s.
- d3da1dc: Make subscription state follow the newest store snapshot, hold the three stores to one contract, and validate the config at startup. See docs/MIGRATION.md (0.28.0).
  - `SubscriptionInfo.stateAsOf` (new Postgres column `state_as_of`, added by `initSchema()`) records the newest snapshot applied: the Apple `signedDate` or Google `eventTimeMillis` of a notification, an Apple transaction's `purchaseDate`, or a live store read. Until the new columns exist the Postgres store saves as 0.27 did. Older notifications no longer roll a record back, so a late EXPIRED or ON_HOLD cannot undo a renewal or recovery.
  - During an Apple billing grace period the new `gracePeriodExpiresAt` (Postgres column `grace_period_expires_at`) holds the grace end, and `grace_period` records grant access until then as Apple requires. `expiresAt` keeps meaning the paid-period end.
  - `GET /onesub/status` evaluates all of a user's subscriptions, not only the most recently written one.
  - `isSubscriptionEntitled()` / `ENTITLED_SUBSCRIPTION_STATUSES` in `@onesub/shared` are the single definition of "active".
  - Every built-in `PurchaseStore` refuses a second non-consumable row for the same user and product with `NON_CONSUMABLE_ALREADY_OWNED` (new `purchaseConflict()` helper). The in-memory store's list ordering now matches Postgres and Redis.
  - `createOneSubMiddleware` validates the config at startup: an unknown `defaultAppId` is refused; an unusable `serviceAccountKey` or a duplicated app id only warns. `database` is optional and deprecated. `node dist/index.js` uses Postgres stores when `DATABASE_URL` is set.
  - A webhook request without a JSON body gets a 400 instead of crashing the handler.
  - `SubscriptionStore.save()` applies the ordering rule atomically (Postgres conditional upsert, a Redis Lua script over `onesub:sub:asof:<id>`), so concurrent deliveries cannot land out of order. An Apple `/validate` receipt is applied as before, except that it no longer undoes a recorded refund (unless signed after it) or ends a running grace period. `ProviderUnavailableError` and `validateGoogleReceiptOrThrow` are exported.
  - A Google subscription record replaced by another (its token is the newer record's `linkedPurchaseToken`) no longer counts in `/onesub/status` (entitlements still count every record, as in 0.27).
  - A Google `SUBSCRIPTION_REVOKED` notification applies whatever its time, as a voided purchase does (it cancels outright; only voided purchases honour `until_expiry`). A refund ends an Apple grace period even under `refundPolicy: 'until_expiry'`.

## 0.16.2

### Patch Changes

- 25f4257: Point each package's `homepage` at https://onesub.pryzm.gg

  npm renders `homepage` as the package's headline link, and every package pointed it at the
  GitHub repository — the same destination npm already derives from `repository`, so the two
  links were redundant and neither introduced the project. They now separate: `homepage` goes
  to the landing page, `repository` still goes to the source. No `repository`, `bugs`, or
  `files` entry changes, and nothing in the shipped code or type surface is affected.

## 0.16.1

### Patch Changes

- cc69411: Tighten MCP provider compatibility. For the SDK, remove the unused Expo peer,
  compile against the real react-native-iap declarations in an isolated peer
  matrix, stop materializing host-owned React Native tooling during repository
  installs, and state the tested v15 peer range explicitly because v16 has a
  different requestPurchase contract. Keep test-only sources and compiled tests
  out of every published npm package archive, and add a release-artifact gate so
  test files, credential-like files, or missing declared entry points fail CI.

## 0.16.0

### Minor Changes

- cab70d4: **Breaking in production:** `POST /onesub/webhook/google` now answers 401 when no
  configured app sets `google.pushAudience`, instead of accepting the request. Adds
  `google.allowUnauthenticatedWebhook` for deployments that authenticate the request in
  front of the server (Cloud Run IAM, VPC-internal ingress, mTLS at a proxy). Nothing
  changes outside `NODE_ENV=production`, matching how the mockMode guard and
  sandbox-receipt rejection are gated.

  The exposure this closes was entitlement _revocation_, not forged entitlement: the
  voided-purchase RTDN path acts on the payload alone, so a caller who knew a
  `purchaseToken` or `orderId` could cancel a subscription or delete a one-time purchase
  row.

  Masking those ids in logs — the obvious-looking fix — does not work. For a Google
  subscription the purchase token **is** the record's `originalTransactionId`,
  deliberately, because RTDNs and `linkedPurchaseToken` chains carry nothing else. It is
  in the database, in every notification payload, and in the webhook lines that
  investigate it. Redacting it from logs would have left the capability intact while
  implying it was protected.

  The startup warning now distinguishes "will reject every request with 401" from "runs
  unauthenticated by explicit opt-in"; update any alert matching the old wording.

  Also, with no configuration: each log field value is cut at 512 characters with
  `…+N more` (an upstream Play error body was interpolated whole into an `Error`
  message, so `err.msg` was unbounded), and a purchase token echoed inside a Play API
  URL is replaced with `/tokens/[redacted]` so it cannot reach the acknowledge, consume
  and validation-failure lines that carry no token field.

## 0.15.1

### Patch Changes

- 3cff4eb: Render each log call into one escaped string, so a caller cannot forge a log line on
  any sink.

  `config.logger` now receives exactly one string per log: the message, contextual
  values as `key=value` pairs, and any stack trace as `   |` continuation lines.

  The guarantee is that **no byte supplied by a caller can begin a line** — weaker
  than "the output has no newlines", and deliberately so. That framing is what lets a
  stack trace stay whole: attacker text may appear inside a record but never at the
  start of one, so a forged `[onesub] admin granted premium to mallory` line is
  impossible while `at ...` frames remain readable.

  Rendering happens in the server rather than being left to the sink because leaving
  it to the sink only works for some of them. `console` escapes strings inside a
  trailing object, but `pino` — which this package's own docs recommend — treats that
  object as a printf interpolation argument, and a JSON-serialising sink drops an
  `Error` to `{}` because its properties are non-enumerable, losing the error
  entirely.

  Field values are quoted when they contain anything outside `[A-Za-z0-9_.:/@+-]`,
  which is a control rather than cosmetics: an unquoted `userId` of
  `alice productId=hacked` would otherwise be parsed as two fields.

  Call sites still using printf-style arguments render sensibly, so the remaining
  migration proceeds file by file with no flag day. Fields are text inside the message
  for now, not typed JSON fields — a typed sink is a planned follow-up. See
  `docs/MIGRATION.md`.

## 0.15.0

### Minor Changes

- a0ee918: Bound how often the metrics endpoints scan the store, and make their aggregation
  testable.

  Every `/onesub/metrics/*` endpoint reduces every record in the subscription or
  purchase store. The dashboard overview calls four of them per render and opts out
  of client-side fetch caching, so an uncached deployment re-scanned both tables on
  every browser refresh, by every operator — with the reduction running
  synchronously on the event loop, where it competes with receipt validation.

  Aggregate responses are now cached for `metricsCacheTtlSeconds` (new config
  field, default `30`, `0` disables). Cache keys are snapped onto the TTL grid
  because the dashboard sends `to = new Date()` at millisecond precision, which
  would otherwise make every request a unique key; the response still echoes the
  caller's own `from`/`to`, so a client always sees the window it asked about.
  Concurrent misses on one key collapse into a single computation.

  The cache is private to each middleware instance rather than shared through the
  `cache` adapter. A metrics key describes "every record in this store" and cannot
  discriminate one store from another, so sharing would let two middlewares in one
  process — or two deployments pointed at one Redis database — read each other's
  totals for any window that happened to match. The trade-off is that a K-process
  deployment recomputes up to K times per window instead of once, which is still a
  fixed bound where there previously was none.

  Nothing that decides entitlement is cached: `/onesub/status`,
  `/onesub/entitlement(s)`, and both validate routes are untouched.

  The reduction itself moved into `metrics-aggregate.ts` as pure functions. It had
  been duplicated across four handlers — each re-implementing the same window
  filter, product/platform tallies, and zero-filled UTC daily bucketing — and was
  unreachable by a test without an HTTP server. Responses are unchanged; the
  semantics now have direct coverage, including the inclusive window bounds and
  UTC bucket assignment, which is what a future SQL-side aggregation will have to
  reproduce.

  Per-request aggregation is still one full store read, so pushing the aggregation
  down into SQL remains worthwhile for large Postgres deployments. That needs
  per-store support and is not included here.

## 0.14.0

### Minor Changes

- 405f6aa: Add sandbox-only entitlement overrides for manual testing.

  Apple provides no way to cancel a sandbox subscription bought with a real Apple
  Account through TestFlight — "Clear Purchase History" in App Store Connect only
  covers sandbox _tester_ accounts. A developer who subscribes once to check the
  paywall stays entitled indefinitely and cannot re-run the purchase flow.

  Deleting server records does not help: `/onesub/validate` re-derives entitlement
  from Apple on every call, so any local edit is overwritten on the next launch.
  The override therefore sits in front of that verdict:

  - `GET /onesub/admin/test-overrides`
  - `PUT /onesub/admin/test-overrides/:userId` — body `{ "entitled": false }`
  - `DELETE /onesub/admin/test-overrides/:userId`

  An override is keyed by `userId` and is honoured **only when the receipt just
  validated came from Sandbox**, so a production customer is unaffected even if an
  override exists for their id. To make that check possible, the Apple validator
  now reports the receipt environment as a transient `SubscriptionInfo.sandbox`
  flag, stripped by the validate route before the record reaches a store — the
  same lifecycle as the existing `boundAccountId`.

  Overrides are process-local and non-persistent by design: they do not survive a
  restart, and in a multi-instance deployment they apply to the instance that
  received the request. This keeps them a debugging aid rather than a product
  feature.

  This is not hypothetical. It hid a paywall entry point from App Review
  (Guideline 2.1(b) "we cannot locate the In-App Purchases") because the reviewer
  had subscribed in an earlier submission and the app hides that entry point for
  subscribers.

## 0.13.0

### Minor Changes

- 2ff25c6: Add `config.consumableProductIds` so orphan replays resolve consumables correctly.

  A store transaction carries no consumable flag, so the SDK learned it from the
  in-flight `purchaseProduct(id, 'consumable')` call. An orphan replay — the app
  died between payment and validation, and the store redelivers at next launch —
  has no such call and fell back to `non_consumable`. That recorded the wrong
  `type` on the server (host grants keyed on `consumable` never fired) and
  acknowledged instead of consumed, permanently blocking repurchase on Android.
  Both failures were silent.

  Hosts that sell consumables should list their product IDs; an explicit
  `purchaseProduct(id, type)` still wins over the list. Behavior is unchanged for
  hosts that do not set it.

## 0.12.0

### Minor Changes

- d41314e: Add `OneSubConfig.appId` — clients of a multi-app server can now name their app.

  The server already matched validate requests by `appId` (falling back to the
  Apple receipt's bundleId, then the default app), but the SDK never sent one.
  That made Android subscriptions unusable for any non-default app: a Google
  purchase token does not name its package, so validation fell through to the
  default app's credentials and was rejected. Set `appId` (the app's server-side
  id, Apple bundleId, or Google packageName) and every subscription/purchase
  validate call — purchase and restore paths alike — carries it. Omitted, the
  wire format is unchanged.

## 0.11.0

### Minor Changes

- 9856a22: Validate receipts for N apps from one onesub instance.

  `OneSubServerConfig.apps[]` lets a single deployment serve several bundles, each with its own Apple bundleId and Google packageName + service account. Previously one instance validated exactly one app, so a second app's receipts were rejected as a bundle/package mismatch.

  An incoming request is matched to an app by, in order: the request's `appId`; the bundleId baked into an Apple receipt (Apple clients therefore need no `appId`); then `defaultAppId`. Google purchase tokens do not name their package, so a Google request for a non-default app must send `appId`.

  Webhooks route the same way — Apple notifications carry their bundleId, Google RTDNs their packageName — so each app's renewals, cancellations and refunds land on that app's credentials. Google push auth accepts any configured app's push service account, since each app pushes from its own GCP project.

  Existing single-app deployments are unaffected: the top-level `apple`/`google` config stays the default app, a client that sends no `appId` still resolves to it, and "open mode" (Google configured with no `packageName`) keeps accepting any package. An `appId` or bundleId that no configured app serves resolves to no provider rather than falling back to the default, so one app's receipt is never validated against another's credentials.

## 0.10.0

### Minor Changes

- 91cdea6: New `productReceiptMaxAgeHours` config (Apple + Google, default 72): the one-time-purchase replay window is now configurable, so historical receipts can be validated on purpose — migrating purchasers from another IAP backend, or e2e tests against real store transactions. The 72h default and its replay-protection semantics are unchanged.

  Also implements the previously-stubbed `e2e.yml` workflow: `test:e2e:apple` fetches a real Apple-signed JWS via the App Store Server API and round-trips it through receipt validation (x5c chain verification live — a tampered JWS must 422); `test:e2e:google` mints real Google OIDC identity tokens to exercise Pub/Sub push auth (audience/issuer/email), plus a real Play Developer API OAuth mint.

## 0.9.0

### Minor Changes

- 141150a: Google subscription lifecycle + validation hardening (review sweep).

  - **Google records are now keyed by `purchaseToken`** instead of `latestOrderId` — RTDN webhooks and `linkedPurchaseToken` chains only carry the token, so refunds/cancellations/renewals previously never found the record created by `/onesub/validate`. See `docs/MIGRATION.md` for the impact on existing rows.
  - **`POST /onesub/validate` now enforces account binding**: a receipt carrying Apple `appAccountToken` / Google `obfuscatedExternalAccountId` can only be bound to a matching `userId` (409 `TRANSACTION_BELONGS_TO_OTHER_USER`), mirroring the one-time purchase guard. Apple ids compare case-insensitively (lowercase-normalized UUIDs), Google ids verbatim.
  - **Webhook idempotency is failure-safe**: `WebhookEventStore` gained an optional `unmark()`, and both webhook routes un-mark the event id when processing fails after dedup-marking — a transient store outage no longer permanently drops the retried event.
  - **Apple webhook enforces `bundleId`** (400 `BUNDLE_ID_MISMATCH`, mirroring the Google packageName check) and **`CONSUMPTION_REQUEST` no longer revokes**: it is a refund _review_ request; only `REFUND`/`REVOKE` remove entitlement.
  - **Google push auth hardened**: OIDC push tokens must carry a Google issuer (both documented forms accepted), and the new `google.pushServiceAccountEmail` config verifies the `email` claim.
  - Unknown Google notification types preserve the stored status instead of resurrecting canceled/expired records — without defeating the Play re-fetch correction.
  - Store fixes: Redis/in-memory userId rebinds clean up the old owner's index (one subscription can no longer stay active on two accounts); Redis `savePurchase` is claim-atomic and self-heals indexes on retry; Postgres pools survive idle-client errors; Postgres `savePurchase` uses `ON CONFLICT` instead of racing SELECT-then-INSERT.
  - Admin: `POST /onesub/purchase/admin/transfer` moves only the named transaction (no longer destroys sibling consumable rows) and reports 404 when the row vanished mid-flight.
  - OpenTelemetry tracing actually activates when `@opentelemetry/api` is installed (the previous loader could never resolve it).

## 0.8.0

### Minor Changes

- Add Apple Family Sharing support, Transaction History API, Promotional Offer signing, and Google oneTimeProductNotification handling.

  - **Apple Family Sharing**: `decodeAppleNotification` now returns `appAccountToken` and `inAppOwnershipType`; webhook uses `appAccountToken` as `userId` when available, corrects existing records whose userId was set to `originalTransactionId` fallback
  - **Apple Transaction History**: new `fetchAppleTransactionHistory()` — paginates GET /inApps/v2/history and returns decoded `AppleTransactionRecord[]`
  - **Apple Promotional Offer signing**: new `signApplePromotionalOffer()` + `POST /onesub/apple/offer-signature` endpoint (requires `config.apple.offerKeyId` + `offerPrivateKey`; protected by admin secret when configured)
  - **Google oneTimeProductNotification**: `decodeGoogleOneTimeProductNotification` + webhook handler that acknowledges PURCHASED tokens to prevent the 3-day auto-refund window
  - **Admin sync**: `POST /onesub/admin/sync-apple/:originalTransactionId` re-fetches subscription state from Apple Status API (sandbox-aware via `?sandbox=true` or existing record's environment)
  - **shared**: new `ADMIN_SYNC_APPLE` and `APPLE_OFFER_SIGNATURE` route constants; new `offerKeyId` and `offerPrivateKey` fields on `OneSubServerConfig.apple`

## 0.7.6

### Patch Changes

- fix: make google.packageName optional in OneSubServerConfig

  Previously required, but the webhook handler already treated it as optional
  at runtime (skips package name check when unset). Type now matches behavior.

  Server google provider gains packageName guards in all five API call sites
  (acknowledgeSubscription, acknowledgeProduct, consumeProduct, validateReceipt,
  validateProductReceipt) to handle the relaxed type safely.

## 0.7.5

### Patch Changes

- 4cf6c6c: v1.0 hardening — cluster-safe runtime, webhook idempotency + queue, dual ESM/CJS build.

  **@onesub/server**

  - Add `RedisSubscriptionStore`, `RedisPurchaseStore`, and `RedisCacheAdapter` for multi-instance deployments. `ioredis` is an optional peer.
  - Introduce `CacheAdapter` interface (in-memory default) routed through Apple JWT / Google OAuth caches. Pass `cache: new RedisCacheAdapter(redis)` in middleware config to share token mints across nodes.
  - Add `WebhookEventStore` for inbound idempotency — `InMemoryWebhookEventStore` for single-instance, `CacheWebhookEventStore` for generic cache backends, and `RedisWebhookEventStore` for Redis (uses atomic `SET NX` — no get→set race). Apple `notificationUUID` and Google Pub/Sub `messageId` are now deduped before any state change when the store is configured.
  - Add `WebhookQueue` interface — `InProcessWebhookQueue` (synchronous, default) and `BullMQWebhookQueue` for Redis-backed durable retries with a dead-letter list. `bullmq` is an optional peer.
  - New admin endpoints when a queue with DLQ support is configured:
    - `GET  /onesub/admin/webhook-deadletters`
    - `POST /onesub/admin/webhook-replay/:id`
  - Build now emits both ESM (`dist/index.js`) and CJS (`dist/index.cjs`) via tsup. `package.json#exports` updated. Bundle size budget enforced via size-limit (~23 KB gzipped each).
  - Hand-maintained OpenAPI 3.1 document exported as `ONESUB_OPENAPI` plus an `openapiHandler()` for self-hosting `/openapi.json`.
  - Optional OpenTelemetry tracing helper `withSpan` — zero overhead when `@opentelemetry/api` is not installed.
  - Postgres schema gains filter-helper indexes (`status`, `platform`, `productId` × `updated_at DESC`) — backs `/onesub/admin/subscriptions` queries without full-table sorts.
  - New ops doc: `docs/POSTGRES.md`.
  - `RedisSubscriptionStore.listAll()` now returns newest-first (sorted set vs random `SMEMBERS`). `listFiltered()` without secondary filters uses a single `ZREVRANGE + ZCARD` — O(log n + limit) instead of full-set pull.

  **@onesub/shared**

  - `AppleNotificationPayload` now exposes the optional top-level `notificationUUID` field that Apple stamps on every notification — used by the new webhook idempotency store.

## 0.7.4

### Patch Changes

- b7afee1: Two related additions backing the dashboard's customer detail page and lifetime-product host insights.

  **Server**

  - New `GET /onesub/admin/customers/:userId` route — returns subscriptions + purchases + entitlements (when configured) for one user in a single round-trip. Always 200 (unknown userId yields empty arrays + omitted entitlements). Gated by `X-Admin-Secret`.
  - New `GET /onesub/metrics/purchases/started?from=&to=&groupBy=day` route — counts non-consumable purchases by `purchasedAt`, mirroring `/metrics/started`'s shape. Consumables are excluded (entitlement-irrelevant). Supports the same `groupBy=day` zero-filled bucketing.
  - `MetricsActiveResponse.byProductPurchases` field — non-consumable product distribution, separate from the existing `byProduct` (which stays subs-only).

  **Shared**

  - New `CustomerProfileResponse` type.
  - New `ROUTES.ADMIN_CUSTOMER_DETAIL` and `ROUTES.METRICS_PURCHASES_STARTED` constants.
  - `MetricsActiveResponse.byProductPurchases` (additive — present in every response, defaults to `{}`).

## 0.7.3

### Patch Changes

- f4ef21f: Add daily bucketing to the metrics endpoints — backs the dashboard's growth chart.

  **Server**

  - `GET /onesub/metrics/started` and `GET /onesub/metrics/expired` accept an optional `groupBy=day` query param. When set, the response includes a `buckets: { date, count }[]` array — one entry per UTC calendar day in the window, zero-filled, sorted ascending.
  - Without `groupBy` the response shape is unchanged (backwards compatible).

  **Shared**

  - New `MetricsBucket` type and `MetricsGroupBy` union (`'none' | 'day'`).
  - `MetricsCountResponse.buckets?` optional field.

## 0.7.2

### Patch Changes

- bc1c343: Add admin endpoint for fetching a single subscription record — backs the dashboard's subscription detail page.

  **Server**

  - New `GET /onesub/admin/subscriptions/:transactionId` route. Returns the matching `SubscriptionInfo`, or `404 TRANSACTION_NOT_FOUND` when the id is unknown. Gated by `X-Admin-Secret` like the rest of the admin scope.
  - Reuses the existing `SubscriptionStore.getByTransactionId` — no new store API surface.

  **Shared**

  - New `ROUTES.ADMIN_SUBSCRIPTION_DETAIL` constant.

## 0.7.1

### Patch Changes

- 8345e13: Add admin endpoint for filtered/paginated subscription listing — backs the dashboard's subscriptions page and ad-hoc operational scripts.

  **Server**

  - New `GET /onesub/admin/subscriptions` route accepting `userId`, `status`, `productId`, `platform`, `limit` (max 200), `offset`. Gated by `X-Admin-Secret`.
  - `SubscriptionStore` interface gains `listFiltered(opts)`. InMemory and Postgres implementations both supported (Postgres uses `updated_at DESC` with parallel count + page query).
  - Admin auth middleware now also covers the `/onesub/admin` scope (was previously only `/onesub/purchase/admin`).

  **Shared**

  - New `ListSubscriptionsQuery` and `ListSubscriptionsResponse` types.
  - New `ROUTES.ADMIN_SUBSCRIPTIONS` constant.

## 0.7.0

### Minor Changes

- 05ac535: Read API for metrics — count-based aggregation endpoints. 운영자/PM이 호스트 dashboard 없이도 핵심 metrics 조회 가능. raw API → Grafana / Metabase로 시각화.

  ### Endpoints

  모두 `X-Admin-Secret` 헤더 필수. `config.adminSecret` 미설정 시 라우터 미마운트.

  - `GET /onesub/metrics/active` — 현시점 entitled 수 (active+grace_period sub + non-consumable purchase). consumable 제외. `byProduct` / `byPlatform` 그룹.
  - `GET /onesub/metrics/started?from=&to=` — `purchasedAt` 기간 내 신규 sub 수 + 그룹.
  - `GET /onesub/metrics/expired?from=&to=` — `expiresAt` 기간 내 + status가 expired/canceled인 sub만 (status=active는 갱신 가능이라 제외).

  ### 평가 정책 (status route와 일관)

  - `activeSubscriptions` = `status ∈ {active, grace_period} AND expiresAt > now`
  - `gracePeriodSubscriptions` = 위의 grace_period subset (at-risk cohort)
  - `nonConsumablePurchases` = type=non_consumable purchase 수 (consumable은 entitlement 평가와 동일하게 제외)

  ### Store API

  - `SubscriptionStore.listAll()`, `PurchaseStore.listAll()` 추가 — InMemory iterate, Postgres `SELECT *`
  - list-then-aggregate 전략. ~100k records까지 OK. 큰 deployment는 SQL aggregate 별개 PR로 최적화

  ### Shared

  - 새 타입: `MetricsActiveResponse`, `MetricsCountResponse`
  - 새 routes: `ROUTES.METRICS_ACTIVE`, `METRICS_STARTED`, `METRICS_EXPIRED`

  ### Future work (별개 PR)

  - 매출 metrics (MRR/LTV) — `config.products: { 'pro_monthly': { price: 9.99, currency: 'USD' } }` 매핑 추가 필요
  - SQL aggregate 최적화 (큰 deployment용)
  - Time-series snapshot (cron으로 hourly/daily 저장 → 시점별 과거 query)

  ### Breaking changes

  없음. 모두 additive:

  - 라우터는 `adminSecret` 명시될 때만 mount (이전 동작 그대로)
  - Store interface 확장 (`listAll`) — 새 메서드 추가, 기존 contract 보존
  - 기존 호출자 무영향

## 0.6.0

### Minor Changes

- 10c5d0a: Entitlements 추상화 — 호스트 앱이 productId 대신 안정적인 entitlement 이름(`'premium'`)으로 권한 체크. productId 변경/promo SKU 추가/마이그레이션이 호스트 코드에 영향 안 줌. RevenueCat의 핵심 추상화를 OSS로.

  ### Server

  - 새 config: `OneSubServerConfig.entitlements: { premium: { productIds: [...] } }`
  - 새 endpoint:
    - `GET /onesub/entitlement?userId=&id=premium` — 단일 체크
    - `GET /onesub/entitlements?userId=` — 모든 entitlement bulk
  - 평가 로직: 활성 subscription(`active`|`grace_period` AND `expiresAt > now`) 또는 non-consumable purchase가 entitlement의 productIds 중 하나와 매칭되면 entitled. consumable은 제외 (one-time resource, ongoing right 아님)
  - `evaluateEntitlement(userId, entitlement, store, purchaseStore)` export — 호스트가 background worker / 커스텀 라우트에서 in-process 평가 가능
  - `SubscriptionStore.getAllByUserId(userId)` 신규 — 한 user의 multi-product 구독 list
  - `InMemorySubscriptionStore`가 user당 multi-record 보관 (이전 single coalesce). `getByUserId`는 latest 단일 반환 contract 호환

  ### Shared

  새 타입: `Entitlement`, `EntitlementsConfig`, `EntitlementStatus`, `EntitlementResponse`, `EntitlementsResponse`
  새 routes: `ROUTES.ENTITLEMENT`, `ROUTES.ENTITLEMENTS`
  새 error codes: `ENTITLEMENT_NOT_FOUND`, `ENTITLEMENTS_NOT_CONFIGURED`

  ### SDK

  - `useOneSub().hasEntitlement(id): boolean`
  - `useOneSub().entitlements: Record<string, EntitlementStatus>`
  - `useOneSub().refreshEntitlements(): Promise<void>`
  - `OneSubProvider`가 mount 시 자동 fetch + `subscribe`/`restore`/`purchaseProduct`/`restoreProduct` 후 자동 refresh
  - API helpers: `checkEntitlement`, `checkEntitlements`
  - 404 (서버에 entitlements 미설정) → 빈 map (throw 안 함)

  ### 사용 예

  ```ts
  // 서버
  app.use(createOneSubMiddleware({
    ...,
    entitlements: {
      premium: { productIds: ['pro_monthly', 'pro_yearly', 'lifetime_pass'] },
      promode: { productIds: ['dev_tools_addon'] },
    },
  }));

  // 클라이언트
  const { hasEntitlement, entitlements } = useOneSub();
  if (hasEntitlement('premium')) {
    // entitled — productId 신경 안 써도 됨
  }
  ```

  ### Breaking changes

  없음. 모두 additive:

  - config 옵션, endpoint, type, store 메서드 모두 신규
  - 기존 `useOneSub` 호출자 무영향 (return shape 추가만)
  - entitlements 설정 안 한 서버는 라우터 미마운트 (이전 동작 그대로)

## 0.5.0

### Minor Changes

- 7b92dc8: 운영 안정성 보강 (Apple JWT 캐시, fetch timeout) + paused 메타데이터(autoResumeTime)

  ### Apple App Store Server API 안정성

  - **JWT 캐시**: `makeAppleApiJwt`에 모듈 레벨 캐시 + Promise dedup (Google `getCachedAccessToken`과 동일 패턴). 20분 TTL, 만료 60초 전부터 refresh. 동시 burst에서도 단일 ECDSA-sign.
    - 이전엔 매 호출마다 sign — webhook 폭주(unknown-tx fallback이 Status API 호출하는 경우 등) 시 CPU 낭비.

  ### Outbound fetch timeout

  - **`http.ts/fetchWithTimeout`** — 모든 outbound 호출에 AbortController 기반 timeout (default 10s) + caller signal 합성 + timer 자동 cleanup
  - 적용: Apple Status API / Consumption Response, Google subscriptionsv2 / products / OAuth / acknowledge×2 / consume (총 8 sites)
  - 이전엔 Node global `fetch`가 default timeout 없어 upstream hang 시 webhook도 hang → request pile-up.

  ### Google paused — autoResumeTime 메타데이터

  - **`SubscriptionInfo.autoResumeTime?: string`** 추가 (Google 전용 옵션 RFC3339)
  - `validateGoogleReceipt`가 `status === 'paused'`일 때만 v2 응답의 `pausedStateContext.autoResumeTime` 추출 (defensive — 다른 상태에 잘못 붙어 와도 무시)
  - 호스트 앱이 단순 "일시정지 중" 대신 "재개 예정: YYYY-MM-DD" UX 표시 가능

  ### Postgres

  - `onesub_subscriptions.auto_resume_time TIMESTAMPTZ` 칼럼 추가
  - `ALTER TABLE IF NOT EXISTS`로 기존 설치 자동 backfill

  ### 인프라 / 위생

  - `.gitattributes` 추가 — `*.ts`/`*.sql`/`*.md` 등 text 소스를 LF로 강제. Windows `core.autocrlf` 환경에서 schema parity test가 silently fail하던 문제 영구 fix
  - `schema.test.ts` `normalize` 함수에 `\r` 제거 — 위와 동일 cross-platform 안전망

  ### 동작 변경

  없음. 모두 additive 또는 internal hardening.

## 0.4.0

### Minor Changes

- fb1af23: 구독/IAP 라이프사이클 보강 — 새 상태(grace_period/on_hold/paused), 환불 정책, Google v2 API 마이그레이션, Apple Subscription Status API 직접 조회

  ### Apple

  - **App Store Server API 직접 조회** (`fetchAppleSubscriptionStatus`) — webhook 유실/순서 꼬임 시 복구. webhook의 unknown-transaction 분기에서도 자동 fallback fetch
  - **`BILLING_RETRY` / `GRACE_PERIOD_EXPIRED` 매핑** — `DID_FAIL_TO_RENEW` (subtype 분기), `GRACE_PERIOD_EXPIRED` 정확히 처리
  - **`CONSUMPTION_REQUEST` 응답 API** — `apple.consumptionInfoProvider` hook으로 환불 결정에 사용량 정보 제공
  - **IAP `REFUND` 처리** — `PurchaseStore.deletePurchaseByTransactionId`로 정확한 단일 row 삭제 (구독 환불과 분리)
  - **`type`/`environment`/`bundleId`/`transactionId` 노출** — `decodeAppleNotification` 반환 확장

  ### Google

  - **Play Developer API v1 → v2 마이그레이션** (`subscriptionsv2.get`) — `subscriptionState` enum 직접 매핑으로 grace_period/on_hold/paused 정확히 잡음 (이전 v1은 expiry/cancelReason 추정)
  - **`acknowledgePurchase` 자동 호출** (구독 + non-consumable IAP) — 미호출 시 3일 내 자동 환불 위험 해결
  - **`voidedPurchasesNotification` 핸들러** — productType=1(구독)은 status 변경, productType=2(IAP)는 row 삭제
  - **`SUBSCRIPTION_PAUSED` (10) → 새 `paused` 상태** — 사용자 의지 일시정지, `on_hold`(결제 실패)와 구분
  - **`SUBSCRIPTION_PRICE_CHANGE_CONFIRMED` (8)** + `google.onPriceChangeConfirmed` hook
  - **`linkedPurchaseToken` 체인 추적** — 업그레이드/다운그레이드 시 이전 record의 userId 자동 인계 (continuity)

  ### 라이프사이클 상태 확장

  `SubscriptionStatus`에 추가:

  - `grace_period`: 결제 실패지만 store가 entitlement 유지 — `active`로 분류 (status route)
  - `on_hold`: grace 끝, retry 중 — entitlement 회수
  - `paused`: 사용자 의지 일시정지 (Google) — entitlement 회수, UX는 `on_hold`와 별개

  > **호환성**: 호스트 앱이 `switch (status)` exhaustive로 다루면 새 case 추가 필요. string 비교만 하면 무영향.

  ### 환불 정책

  `OneSubServerConfig.refundPolicy?: 'immediate' | 'until_expiry'` (default `'immediate'`):

  - 구독 환불 시 즉시 status=canceled (default) vs 만료까지 entitlement 유지
  - IAP는 정책 무관 — 항상 즉시 삭제 (만료 개념 없음)

  ### Status route 안전망

  `active` 판정에 `expiresAt > now` 체크 추가 — `until_expiry` 모드 자연 만료 + EXPIRED webhook 유실 대비 stale-record backstop.

  ### Postgres

  `onesub_subscriptions.linked_purchase_token TEXT` 칼럼 추가. `ALTER TABLE IF NOT EXISTS`로 기존 설치 자동 backfill.

  ### 동작 변경 (worth noting)

  - `validateGoogleReceipt`가 PAUSED 상태를 `'paused'` 반환 (이전 `'on_hold'`)
  - Google webhook의 grace_period 알림이 `grace_period` 상태로 정확히 분류 (이전엔 잘못 `active`로)
  - Google webhook의 on_hold 알림이 `on_hold` 상태로 정확히 분류 (이전엔 무처리)
  - Apple/Google 구독 환불 알림 시 `status='canceled'` (이전 동작 유지) — `refundPolicy='until_expiry'`로 옵트인 변경 가능

## 0.3.5

### Patch Changes

- 35b7ca1: 오픈소스 채택의 진입장벽을 낮추기 위한 2단계 작업 + 보안/버그 fix.

  **@onesub/shared**:

  - `MOCK_RECEIPT_PREFIX` 상수 export — 테스트 시나리오별 prefix (REVOKED / EXPIRED / INVALID / BAD_SIG / NETWORK_ERROR / SANDBOX)
  - `OneSubServerConfig.apple.mockMode` + `.google.mockMode` 필드 추가

  **@onesub/server**:

  - 신규 `providers/mock.ts` — Apple/Google API 없이 동작하는 mock 구현. receipt 문자열 prefix로 시나리오 결정, `sha256(receipt)` 기반 결정적 transactionId
  - `validateAppleReceipt` / `validateAppleConsumableReceipt` / `validateGoogleReceipt` / `validateGoogleProductReceipt`가 `config.*.mockMode` 체크 후 mock으로 분기
  - **보안 가드**: `NODE_ENV=production` + `mockMode: true` 조합 시 `createOneSubMiddleware`가 hard throw. mockMode는 임의 영수증을 valid로 받아서 프로덕션에서 실수로 켜지면 사기 피해
  - **버그 fix**: Admin auth 미들웨어가 호스트 앱의 모든 라우트(예: `/health`)를 401로 가로채던 오래된 버그. `router.use(authMw)` → `router.use('/onesub/purchase/admin', authMw)` 로 path-scoped. 회귀 테스트 추가
  - `GoogleProductResult` mock 파라미터명 `purchaseToken` → `receipt`로 real provider와 통일

  **@onesub/cli**:

  - 신규 `onesub dev [--port N]` 서브커맨드 — in-memory 스토어 + 양쪽 mockMode의 onesub 서버를 1줄로 기동. Apple/Google 자격증명 없이 `POST /onesub/validate` / `POST /onesub/purchase/validate` / 웹훅까지 전 플로우 로컬 검증 가능
  - 127.0.0.1로만 bind (ngrok/포트포워드 실수로 dev-admin-secret 노출 방지)
  - `@onesub/server` + `express` runtime dep 추가 (dev 명령만 사용, lazy import로 init 명령 실행 시에는 로드 안 함)

  **사용 예**:

  ```bash
  npx @onesub/cli dev
  # → http://localhost:4100 — Apple/Google 없이 바로 curl 테스트 가능
  curl -X POST http://localhost:4100/onesub/purchase/validate \
    -H "Content-Type: application/json" \
    -d '{"platform":"apple","receipt":"MOCK_VALID_x","userId":"u1","productId":"prem","type":"non_consumable"}'
  # → { "valid": true, "action": "new", ... }

  # 에러 시나리오 재현
  -d '{"...","receipt":"MOCK_REVOKED_x", ...}'
  # → 422 { "errorCode": "RECEIPT_VALIDATION_FAILED" }
  ```

  tests: 140 → 165 (+25 신규 — classifyMockReceipt 8 cases / mock validators 11 cases / HTTP integration 5 cases / prod guard 1 case / admin middleware scope regression 1 case).

## 0.3.4

### Patch Changes

- 63580dc: Debug 모드 추가. `config.debug: true`로 SDK의 구매/복원 lifecycle 전 구간에서 `[onesub]` prefix 붙은 trace 로그가 자동 출력 — integration 진단 시간 단축 목적.

  **@onesub/shared**: `OneSubConfig`에 `debug?: boolean` + `logger?: OneSubLogger` 추가. `logger` 생략 시 `console` 사용.

  **@jeonghwanko/onesub-sdk**: 새 `createSdkLogger(config)` 헬퍼가 `{ trace, info, warn, error }` sink를 만들어 Provider + `handlePurchaseEvent`에 주입. `trace`는 `debug === true`일 때만 활성화(그 외엔 no-op). 기록 지점:

  - Provider mount / unmount (serverUrl, userId, mockMode, pending in-flight count)
  - IAP `initConnection` 시작/성공/실패
  - Listener attach, drain window 열림/닫힘 (원인 포함)
  - 각 `purchaseUpdatedListener` 이벤트: productId, transactionId, productType, hasInFlight, matchingAllowed, matched
  - 서버 validate 요청/결과 (valid, action, errorCode)
  - finishTransaction 호출, reject/resolve 결과
  - `subscribe()` / `purchaseProduct()` 진입 (drainReady 상태 포함)
  - `purchaseErrorListener` 이벤트 (RN-IAP code → OneSubErrorCode 매핑)

  **사용법**:

  ```tsx
  <OneSubProvider
    config={{ serverUrl, productId, debug: __DEV__ }}
    userId={userId}
  >
    <App />
  </OneSubProvider>
  ```

  샘플 출력:

  ```
  [onesub] provider mount { serverUrl: ..., userId: 'user_1', mockMode: false }
  [onesub] initConnection ok
  [onesub] listeners attached; drain window open { drainMs: 2500 }
  [onesub] drain released { reason: 'timeout', waiters: 0 }
  [onesub] subscribe() called { productId: 'pro_monthly', drainReady: true }
  [onesub] event received { productId: 'pro_monthly', transactionId: 'tx_42', matched: true }
  [onesub] subscription validated { productId: 'pro_monthly', action: 'new' }
  ```

  프로덕션에선 `debug`를 false/omit 하면 trace 경로는 JS 엔진 dead code로 무부담.

  커스텀 logger 사용 예 (`pino` 등):

  ```tsx
  <OneSubProvider config={{ ..., logger: pinoInstance, debug: true }} ... />
  ```

  테스트 8 cases 추가 (logger 5 + purchaseFlow logger 3).

## 0.3.3

### Patch Changes

- 636ce9f: 구조화된 에러 코드 시스템 추가 — 오픈소스 소비자가 프로그램으로 에러를 분기할 수 있도록.

  **@onesub/shared**: `ONESUB_ERROR_CODE` 상수 + `OneSubErrorCode` 타입 (26개 코드). 모든 response 타입에 `errorCode: OneSubErrorCode` 필드 추가 (기존 `error: string`은 하위호환 유지).

  **@onesub/server**: validate / status / purchase / webhook / admin 모든 에러 응답에 `errorCode` 포함. 신규 `errors.ts`의 `sendError(res, status, code, msg)` / `sendZodError(res, err)` 헬퍼로 15+ 중복 블록 통합.

  **@jeonghwanko/onesub-sdk**: `OneSubError` 클래스 + `isOneSubError` / `toOneSubError` / `isOneSubErrorCode` 가드 export. SDK가 throw하는 모든 에러(timeout / cancel / concurrent / validation / no-receipt 등)가 `OneSubError` 인스턴스 — `.code`로 분기 가능.

  소비자 사용 예:

  ```ts
  import { OneSubError, ONESUB_ERROR_CODE } from "@jeonghwanko/onesub-sdk";

  try {
    await purchaseProduct("premium", "non_consumable");
  } catch (err) {
    if (err instanceof OneSubError) {
      switch (err.code) {
        case ONESUB_ERROR_CODE.USER_CANCELLED:
          return;
        case ONESUB_ERROR_CODE.NON_CONSUMABLE_ALREADY_OWNED:
          return showAlert("이미 구매한 상품입니다.");
        default:
          return showAlert("결제 실패");
      }
    }
    throw err;
  }
  ```

  검증: 28개 신규 테스트 추가 (OneSubError 10 + purchaseFlow 에러코드 5 + 서버 HTTP 13), 총 104 → 132 pass.

## 0.3.2

### Patch Changes

- a62f241: OSS readiness pass: pluggable logger (`OneSubServerConfig.logger` / `setLogger`), canonical Postgres `sql/schema.sql` with runtime parity test, webhook retry semantics documented (4xx vs 5xx), per-package READMEs for npm, new `@onesub/cli` scaffolding package (`npx @onesub/cli init`), Apple Root CA G3 bundle protected by unit tests.

  No API breakage — all additions are backward compatible.
