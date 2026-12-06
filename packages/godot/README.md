# OneSub for Godot

A pure-GDScript Godot 4 addon that validates in-app purchases with a self-hosted
[`@onesub/server`](../server/README.md) before the store purchase is finished.

It ships **no native code**. The game keeps the billing plugin it already uses, and a OneSub
adapter listens to that plugin:

| Adapter | Billing plugin | Stores |
|---|---|---|
| `OneSubGodotIapAdapter` | [OpenIAP `godot-iap`](https://github.com/hyodotdev/openiap/tree/main/libraries/godot-iap) | Google Play + App Store (StoreKit 2) |
| `OneSubGooglePlayBillingAdapter` | [godot-google-play-billing](https://github.com/godot-sdk-integrations/godot-google-play-billing) (official) | Google Play |
| `OneSubStoreKit2IosAdapter` | [godot_ios_plugin_iap](https://github.com/hrk4649/godot_ios_plugin_iap) | App Store (StoreKit 2) |

The official `InAppStore` iOS plugin (godot-ios-plugins) is **not supported**: it is StoreKit 1 and
only exposes the base64 app receipt, while OneSub verifies StoreKit 2 signed transactions (JWS).
Any other plugin works through `OneSub.validate_receipt()` or a custom `OneSubAdapter` subclass.

## Install

1. Copy `packages/godot/addons/onesub` into your project as `res://addons/onesub`.
2. Enable **OneSub** in *Project Settings → Plugins*. This registers the `OneSub` autoload.

Requires Godot 4. A headless suite (`tests/`, run per `docs/TESTING.md`) covers it on Godot 4.7.2;
not yet tested on a device against real store sandboxes.
Android exports need the **Internet** permission for `HTTPRequest`.

## Use

```gdscript
func _ready() -> void:
    var error := OneSub.configure({
        "server_url": "https://api.example.com",
        "app_id": "com.example.game",            # Android package name / iOS bundle ID
        "products": {
            "coins_100": "consumable",
            "remove_ads": "non_consumable",
            "pro_monthly": "subscription",
        },
        "user_id": func(): return Account.player_id,
    })
    if error != "":
        return
    OneSub.use_adapter(OneSubGodotIapAdapter.new($GodotIap))
    OneSub.purchase_succeeded.connect(_on_purchase_succeeded)
    OneSub.purchase_failed.connect(_on_purchase_failed)
    OneSub.subscription_changed.connect(_on_subscription_changed)
    OneSub.restore()

func buy(product_id: String, props) -> void:
    OneSub.track_purchase(product_id)   # failures for it go to purchase_failed
    $GodotIap.request_purchase(props)   # buy through your plugin as usual

func _on_purchase_succeeded(product_id: String, result: OneSubResult) -> void:
    # Dedupe grants on the transaction ID so a crash between validation and saving cannot
    # lose or double a grant.
    var tx := str(result.purchase.get("transactionId", ""))
    if product_id == "coins_100" and not Wallet.has_granted(tx):
        Wallet.grant(tx, 100)
```

| API | Purpose |
|---|---|
| `configure(options) -> String` | Server URL, `app_id`, product types, `user_id` Callable, `timeout_seconds`. Returns `""` or the error |
| `use_adapter(adapter)` | Connect a store adapter |
| `track_purchase(product_id)` | Mark a purchase as player-initiated before calling the plugin |
| `restore()` | Validate everything the store still holds; reports missing subscriptions as `NOT_ENTITLED` |
| `validate_receipt(platform, receipt, product_id) -> OneSubResult` | Plugin-agnostic, validate only, finishes nothing |

Signals: `purchase_succeeded`, `purchase_restored`, `purchase_failed` (player-initiated only),
`validation_failed` (background), `purchase_pending`, `subscription_changed(product_id, entitlement)`.

`OneSubResult.entitlement()` returns `ENTITLED`, `NOT_ENTITLED` or `UNKNOWN`. `UNKNOWN` means the
server never answered — keep the cached entitlement; never revoke on it.

Runtime flow, server setup and testing against the mock server:
[`docs/GODOT-INTEGRATION.md`](../../docs/GODOT-INTEGRATION.md).
