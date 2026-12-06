class_name OneSubGooglePlayBillingAdapter
extends OneSubAdapter

## Adapter for the official Godot Google Play Billing plugin
## (godot-sdk-integrations/godot-google-play-billing, Godot 4 Android v2 plugin).
##
## Pass the plugin's `BillingClient` node after the game has called `start_connection()`.
##
## [codeblock]
## var billing := BillingClient.new()
## add_child(billing)
## billing.start_connection()
## OneSub.use_adapter(OneSubGooglePlayBillingAdapter.new(billing))
## OneSub.track_purchase("remove_ads")
## billing.purchase("remove_ads")
## [/codeblock]
##
## Keys read (plugin `Utils.purchaseToDictionary`): `purchase_token`, `product_ids`, `order_id`,
## `purchase_state` (1 = purchased, 2 = pending), `is_acknowledged`. Responses carry
## `response_code` (0 = OK, 1 = user cancelled), `debug_message` and `purchases`.
##
## `fetch_owned()` issues two `query_purchases` calls in a row and waits on the shared
## `query_purchases_response` signal, so do not run your own `query_purchases` at the same time.

const RESPONSE_OK := 0
const RESPONSE_USER_CANCELED := 1
const PRODUCT_TYPE_INAPP := 0  # BillingClient.ProductType.INAPP
const PRODUCT_TYPE_SUBS := 1   # BillingClient.ProductType.SUBS
const PURCHASE_STATE_PENDING := 2

var billing: Object


func _init(billing_client: Object) -> void:
	billing = billing_client


func attach(host: Node) -> void:
	super.attach(host)
	if billing == null:
		push_error("[onesub] OneSubGooglePlayBillingAdapter needs the BillingClient node.")
		return
	if not billing.on_purchase_updated.is_connected(_on_purchase_updated):
		billing.on_purchase_updated.connect(_on_purchase_updated)


func detach() -> void:
	if billing != null and billing.on_purchase_updated.is_connected(_on_purchase_updated):
		billing.on_purchase_updated.disconnect(_on_purchase_updated)
	super.detach()


func finish(purchase: Dictionary, product_type: String) -> void:
	# The OneSub server also consumes / acknowledges Google purchases it validates; doing it here
	# too keeps the device's billing cache current. A second consume answering "not owned" is fine.
	var token := _string(purchase.get("receipt"))
	if billing == null or token.is_empty():
		return
	var raw = purchase.get("raw")
	if product_type == "consumable":
		billing.consume_purchase(token)
	elif not (raw is Dictionary and raw.get("is_acknowledged", false)):
		billing.acknowledge_purchase(token)


func fetch_owned() -> Dictionary:
	if billing == null:
		return {"ok": false, "error": "BillingClient node is missing."}
	# Without a connected native plugin (editor, desktop, iOS) query_purchases does nothing and the
	# response signal would never arrive.
	if not billing.is_ready():
		return {"ok": false, "error": "Google Play Billing is not connected."}
	var purchases: Array = []
	for product_type in [PRODUCT_TYPE_INAPP, PRODUCT_TYPE_SUBS]:
		billing.query_purchases(product_type)
		var response = await billing.query_purchases_response
		if not response is Dictionary or int(response.get("response_code", -1)) != RESPONSE_OK:
			var message := "Google Play could not list purchases."
			if response is Dictionary:
				message = _string(response.get("debug_message", message))
			return {"ok": false, "error": message}
		for item in response.get("purchases", []):
			if item is Dictionary:
				var normalized := normalize(item)
				if not normalized.is_empty():
					purchases.append(normalized)
	return {"ok": true, "purchases": purchases}


## Converts one plugin purchase Dictionary to OneSub's shape. Empty when it is unusable.
static func normalize(source: Dictionary) -> Dictionary:
	var product_ids = source.get("product_ids", [])
	if not (product_ids is Array or product_ids is PackedStringArray) or product_ids.is_empty():
		return {}
	return {
		"product_id": _string(product_ids[0]),
		"receipt": _string(source.get("purchase_token")),
		# order_id is null for some test / pending purchases; the token is unique either way.
		"transaction_id": _string(source.get("purchase_token")),
		"platform": "google",
		"pending": int(source.get("purchase_state", 0)) == PURCHASE_STATE_PENDING,
		"raw": source,
	}


func _on_purchase_updated(response: Dictionary) -> void:
	var code := int(response.get("response_code", -1))
	if code != RESPONSE_OK:
		var message := _string(response.get("debug_message"))
		if code == RESPONSE_USER_CANCELED:
			message = "Purchase cancelled."
		elif message.is_empty():
			message = "Google Play billing error %d." % code
		_emit_error("", message)
		return
	for item in response.get("purchases", []):
		if item is Dictionary:
			var normalized := normalize(item)
			if not normalized.is_empty():
				_emit_purchase(normalized)
