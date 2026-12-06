extends Node

## OneSub autoload: validates every store purchase with a self-hosted OneSub server before the
## purchase is finished (acknowledged, consumed, or `finishTransaction`-ed).
##
## OneSub does not start purchases. The game keeps calling its own billing plugin to buy; an
## adapter (see `adapters/`) listens to that plugin, hands each purchase to OneSub, and finishes it
## only after the server says the player is entitled. That keeps Android base plans, offer tokens
## and every plugin-specific purchase option in the plugin, where they belong.
##
## [codeblock]
## OneSub.configure({
##     "server_url": "https://api.example.com",
##     "app_id": "com.example.game",
##     "products": {"coins_100": "consumable", "remove_ads": "non_consumable", "pro": "subscription"},
##     "user_id": func(): return Account.player_id,
## })
## OneSub.use_adapter(OneSubGodotIapAdapter.new($GodotIap))
## OneSub.purchase_succeeded.connect(_on_purchase_succeeded)
## [/codeblock]

## A purchase the store just completed was validated and finished. For a consumable, grant it only
## when `result.action == "new"`; "restored" means this transaction was already recorded.
signal purchase_succeeded(product_id: String, result: OneSubResult)
## A restore found an owned non-consumable or subscription and onesub confirmed it.
signal purchase_restored(product_id: String, result: OneSubResult)
## Raised only for a purchase the player started (see `track_purchase`). Safe to show in UI.
signal purchase_failed(product_id: String, message: String)
## A background check (restore, launch-time replay of an unfinished purchase) failed. The player
## did not ask for this, so do not present it as a failed purchase.
signal validation_failed(product_id: String, message: String)
## The store is waiting on payment or parental approval. Nothing is finished yet.
signal purchase_pending(product_id: String)
## Entitlement for a subscription changed. `entitlement` is a `OneSubResult.Entitlement` value;
## `UNKNOWN` means "keep your cached entitlement", never "revoke".
signal subscription_changed(product_id: String, entitlement: int)

const PRODUCT_TYPES := ["consumable", "non_consumable", "subscription"]

var _client: OneSubClient
var _adapter: Object
var _products: Dictionary = {}
var _user_id_provider: Callable
var _configured := false
var _in_flight: Dictionary = {}
var _user_initiated: Array[String] = []


## Applies settings. Returns an empty String on success, otherwise the configuration error.
##
## Keys: `server_url` (required), `products` (required: product ID -> "consumable",
## "non_consumable" or "subscription"), `user_id` (required: Callable returning the signed-in
## player's stable ID), `app_id` (recommended: the Android package name / iOS bundle ID),
## `timeout_seconds` (optional, default 15).
func configure(options: Dictionary) -> String:
	_configured = false
	var url := str(options.get("server_url", ""))
	var url_error := OneSubClient.validate_server_url(url)
	if not url_error.is_empty():
		return _config_error(url_error)

	var products = options.get("products", {})
	var products_error := validate_products(products)
	if not products_error.is_empty():
		return _config_error(products_error)

	var provider = options.get("user_id")
	if not provider is Callable or not (provider as Callable).is_valid():
		return _config_error("OneSub needs a `user_id` Callable that returns the signed-in player ID.")

	_client = OneSubClient.new(self, url, str(options.get("app_id", "")))
	if options.has("timeout_seconds"):
		_client.timeout_seconds = float(options["timeout_seconds"])
	_products = (products as Dictionary).duplicate()
	_user_id_provider = provider
	_configured = true
	return ""


static func validate_products(products: Variant) -> String:
	if not products is Dictionary or (products as Dictionary).is_empty():
		return "At least one OneSub product is required."
	for id in products:
		if not id is String or (id as String).strip_edges().is_empty():
			return "Every OneSub product requires a non-empty product ID."
		if id != (id as String).strip_edges():
			return "OneSub product ID must not have leading or trailing whitespace: '%s'" % id
		if not PRODUCT_TYPES.has(products[id]):
			return "OneSub product '%s' has an invalid product type." % id
	return ""


func is_configured() -> bool:
	return _configured


func get_product_type(product_id: String) -> String:
	return str(_products.get(product_id, ""))


## Connects a store adapter. Replaces (and detaches) any previous one.
func use_adapter(adapter: Object) -> void:
	if _adapter != null and _adapter.has_method("detach"):
		_adapter.detach()
	_adapter = adapter
	if _adapter != null:
		_adapter.attach(self)


## Call right before you ask the billing plugin to buy `product_id`. Failures for a tracked
## product go to `purchase_failed`; everything else goes to `validation_failed`.
func track_purchase(product_id: String) -> void:
	if not _user_initiated.has(product_id):
		_user_initiated.append(product_id)


## Plugin-agnostic entry point: validates a receipt you already hold and returns the result. It
## does not finish anything — use this with a billing plugin no adapter covers.
## `platform` is "apple" (StoreKit 2 JWS) or "google" (purchase token).
func validate_receipt(platform: String, receipt: String, product_id: String) -> OneSubResult:
	if not _configured:
		return OneSubResult.failure(OneSubResult.ERROR_NOT_CONFIGURED, "Call OneSub.configure() first.")
	var product_type := get_product_type(product_id)
	if product_type.is_empty():
		return OneSubResult.failure(
			OneSubResult.ERROR_NOT_CONFIGURED, "Product '%s' is not in OneSub products." % product_id)
	return await _client.validate(platform, receipt, _current_user_id(), product_id, product_type)


## Asks the adapter for everything the store still holds and validates it. Subscriptions the
## store answered for but did not list are reported as NOT_ENTITLED — the only signal that may
## clear a cached subscription. If the store cannot be reached, nothing is cleared.
func restore() -> void:
	if not _configured or _adapter == null:
		validation_failed.emit("", "OneSub is not configured with a store adapter.")
		return
	var answer: Dictionary = await _adapter.fetch_owned()
	if not answer.get("ok", false):
		validation_failed.emit("", str(answer.get("error", "The store could not list purchases.")))
		return

	var owned_subscriptions: Array[String] = []
	for purchase in answer.get("purchases", []):
		var product_id := str(purchase.get("product_id", ""))
		var product_type := get_product_type(product_id)
		if product_type == "subscription" and not owned_subscriptions.has(product_id):
			# Pending purchases still count as owned: a just-bought subscription must not be
			# reported as gone while it waits for acknowledgement or approval.
			owned_subscriptions.append(product_id)
		if product_type.is_empty():
			continue
		# A consumable the store still lists was never finished: treat it as a new purchase so the
		# game gets a chance to grant it (it checks `result.action`).
		handle_purchase(purchase, product_type == "consumable")

	for product_id in _products:
		if _products[product_id] == "subscription" and not owned_subscriptions.has(product_id):
			subscription_changed.emit(product_id, OneSubResult.Entitlement.NOT_ENTITLED)


## Called by adapters with a normalized purchase:
## `{product_id, receipt, transaction_id, platform, pending, raw}`.
## `is_new` is true for purchases from the store's update stream (and unfinished consumables),
## false for owned items replayed by `restore()`.
func handle_purchase(purchase: Dictionary, is_new: bool = true) -> void:
	var product_id := str(purchase.get("product_id", ""))
	if not _configured:
		_fail(product_id, "OneSub is not configured.")
		return
	var product_type := get_product_type(product_id)
	if product_type.is_empty():
		# Not a OneSub product; the game may sell other things through the same plugin.
		return
	if purchase.get("pending", false):
		purchase_pending.emit(product_id)
		return

	var receipt := str(purchase.get("receipt", ""))
	var transaction_id := str(purchase.get("transaction_id", ""))
	var key := transaction_id if not transaction_id.is_empty() else "%s:%s" % [product_id, receipt]
	if _in_flight.has(key):
		return
	_in_flight[key] = true

	var result: OneSubResult = await _client.validate(
		str(purchase.get("platform", "")), receipt, _current_user_id(), product_id, product_type)
	_in_flight.erase(key)

	if product_type == "subscription":
		subscription_changed.emit(product_id, result.entitlement())

	if not result.is_entitled():
		_fail(product_id, result.error if not result.error.is_empty() else "onesub rejected the receipt.")
		return

	# Finish only after onesub said yes: an unfinished purchase is retried by the store, a finished
	# one that onesub never recorded is lost.
	if _adapter != null:
		await _adapter.finish(purchase, product_type)

	if is_new:
		_user_initiated.erase(product_id)
		purchase_succeeded.emit(product_id, result)
	else:
		purchase_restored.emit(product_id, result)


## Called by adapters when the store reports a failed or cancelled purchase.
func handle_store_error(product_id: String, message: String) -> void:
	_fail(product_id, message)


func _fail(product_id: String, message: String) -> void:
	var target := product_id
	# Some plugins report errors without a product ID. Attribute it to the purchase the player
	# started, when there is exactly one.
	if target.is_empty() and _user_initiated.size() == 1:
		target = _user_initiated[0]
	if _user_initiated.has(target):
		_user_initiated.erase(target)
		purchase_failed.emit(target, message)
	else:
		validation_failed.emit(target, message)


func _current_user_id() -> String:
	if not _user_id_provider.is_valid():
		return ""
	var value = _user_id_provider.call()
	return str(value) if value != null else ""


func _config_error(message: String) -> String:
	push_error("[onesub] %s" % message)
	return message


func _exit_tree() -> void:
	if _adapter != null and _adapter.has_method("detach"):
		_adapter.detach()
