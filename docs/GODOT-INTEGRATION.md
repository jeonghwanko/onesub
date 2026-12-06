# Godot Integration Guide

This guide connects a Godot 4 game to a self-hosted OneSub server with the GDScript addon in
[`packages/godot`](../packages/godot/README.md). The addon validates purchases and decides when they
may be finished. The game still owns its billing plugin, authentication, entitlement persistence,
fulfillment, shop UI and player messaging.

## How It Differs From Unity Core

Unity Core drives Unity IAP end to end, including `Buy`. Godot has no built-in IAP layer, and the
community billing plugins disagree on purchase options (Android base plans and offer tokens in
particular). So the Godot addon deliberately **does not start purchases**: the game keeps calling its
plugin, and a OneSub adapter listens to the plugin's purchase events.

## Runtime Flow

```text
Player taps Buy
    -> game calls OneSub.track_purchase(id), then its billing plugin
    -> plugin reports the purchase; the adapter normalizes it
    -> OneSub posts the purchase token (Google) or StoreKit 2 JWS (Apple) to @onesub/server
    -> server verifies and records it
    -> entitled: adapter acknowledges / consumes / finishes it, then purchase_succeeded fires
    -> not entitled or no answer: nothing is finished; the store delivers it again later
```

These rules match Unity Core and are load-bearing:

- **Finish only after an entitled answer.** An unfinished purchase is retried by the store. A
  finished purchase that the server never recorded is lost.
- **Only a 4xx is a verdict, and not every 4xx.** 401, 403, 408 and 429 are excluded. A timeout, a
  5xx or a malformed response gives `OneSubResult.Entitlement.UNKNOWN`. Keep the cached
  subscription then; never revoke on `UNKNOWN`.
- **Only a successful store listing clears a subscription.** `restore()` sends `NOT_ENTITLED` for a
  configured subscription only when the store answered and did not list it, counting pending
  purchases as owned. When the store cannot be reached, nothing changes.
- **Apple needs StoreKit 2.** The server verifies JWS signed transactions. A StoreKit 1 app receipt
  or a bare transaction ID is rejected on the device with `NO_RECEIPT_DATA` before any request is
  sent. Otherwise the server's 4xx would read as a verdict against a purchase that may be valid.

## 1. Configure the Server

Configure `apple.bundleId` and `google.packageName` exactly as in
[`UNITY-INTEGRATION.md`](UNITY-INTEGRATION.md#1-configure-the-onesub-server). Pass the same
identifier as `app_id` in `OneSub.configure()`. Godot has no portable runtime API for the
application ID, so the addon does not guess. A Google purchase token does not name its app, so on a
multi-app server a missing `app_id` falls back to the default app.

## 2. Install the Addon

Copy `packages/godot/addons/onesub` to `res://addons/onesub` and enable **OneSub** under
*Project Settings → Plugins*. Pin a known commit of this repository for reproducible builds.

Android exports must enable the **Internet** permission. Without it every request fails at the
transport level, and every result comes back `UNKNOWN`.

## 3. Pick an Adapter

| Your billing plugin | Adapter | Notes |
|---|---|---|
| OpenIAP `godot-iap` | `OneSubGodotIapAdapter.new(godot_iap_node)` | Both stores. Pass your existing `GodotIap` node; do not create a second one |
| godot-google-play-billing | `OneSubGooglePlayBillingAdapter.new(billing_client)` | Android. `restore()` issues its own `query_purchases` calls |
| godot_ios_plugin_iap (`IOSInAppPurchase`) | `OneSubStoreKit2IosAdapter.new(Engine.get_singleton("IOSInAppPurchase"))` | iOS. The adapter turns auto-finish off |
| godot-ios-plugins `InAppStore` | not supported | StoreKit 1 only; switch to a StoreKit 2 plugin |
| anything else | subclass `OneSubAdapter`, or call `OneSub.validate_receipt()` | See `adapters/onesub_adapter.gd` for the contract |

Games that use separate Android and iOS plugins choose the adapter at runtime:

```gdscript
if Engine.has_singleton("IOSInAppPurchase"):
    OneSub.use_adapter(OneSubStoreKit2IosAdapter.new(Engine.get_singleton("IOSInAppPurchase")))
elif Engine.has_singleton("GodotGooglePlayBilling"):
    OneSub.use_adapter(OneSubGooglePlayBillingAdapter.new(billing_client))
```

## 4. Handle Results

- `purchase_succeeded(product_id, result)`: a newly completed purchase was validated and finished.
  For a consumable, keep a record of the `result.purchase.transactionId` values you have granted
  and grant each one once. `result.action` is `"restored"` when the server had already recorded the
  transaction, for example after an interrupted finish, so it cannot tell you whether the game saved
  the grant before it died.
- `purchase_restored(product_id, result)`: `restore()` confirmed an owned non-consumable or
  subscription.
- `subscription_changed(product_id, entitlement)`: store the entitlement on `ENTITLED` and
  `NOT_ENTITLED`, and ignore it on `UNKNOWN`.
- `purchase_failed(product_id, message)`: fires only for products passed to `track_purchase`. Safe
  to show the player.
- `validation_failed(product_id, message)`: fires for background checks. Log it and do not show it
  as a failed purchase.

Call `OneSub.use_adapter()` and `OneSub.restore()` at launch, after sign-in. `restore()` validates
owned items and replays unfinished purchases, consumables included. Validation without a user ID
fails with `USER_ID_REQUIRED` and finishes nothing, so the purchase is offered again on the next
`restore()`.

The authoritative entitlement remains the server's status routes (`/onesub/status`,
`/onesub/purchase/status`). See [`../packages/server/README.md`](../packages/server/README.md).

## 5. Test Without a Store

Run the mock server from this checkout:

```bash
npm run build && node packages/cli/dist/index.js dev --port 4100
```

Point the addon at `http://127.0.0.1:4100`, not `http://localhost:4100`. The dev server binds only
the IPv4 loopback. Godot's `HTTPRequest` resolves `localhost` to `::1` and does not fall back to
IPv4, so every request times out and comes back `UNKNOWN`. The same applies to any server you bind
to a single address family.

Then validate mock receipts directly, with no billing plugin:

```gdscript
var result := await OneSub.validate_receipt("google", "MOCK_VALID_1", "pro_monthly")
print(result.entitlement(), " ", result.error_code)
```

Against `onesub dev`, leave `app_id` out of `OneSub.configure()`. The dev server hosts only its
default app, so an explicit `app_id` answers `500 GOOGLE_CONFIG_MISSING`, and the addon reports
that as `UNKNOWN`. The addon sends an Apple receipt only when it has the three-part JWS shape. A
mock Apple receipt therefore needs dots in it, for example `MOCK_VALID_a.b.c`. A plain mock string
sent as `"apple"` stops on the device with `NO_RECEIPT_DATA`.

Mock receipt prefixes, which select valid, expired, revoked, invalid and network-error outcomes,
are listed in [`TESTING.md`](TESTING.md). Real Apple and Google sandbox purchases still need a device
build with the billing plugin installed.

## Security

Only the public server URL, `app_id` and product IDs belong in the Godot project. Never put App
Store Connect keys, Google service-account JSON, admin secrets or database URLs in the game. See
[`SECURITY.md`](SECURITY.md).
