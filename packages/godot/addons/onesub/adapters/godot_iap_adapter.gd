class_name OneSubGodotIapAdapter
extends OneSubAdapter

## Adapter for OpenIAP's `godot-iap` (hyodotdev/openiap, `libraries/godot-iap`): Google Play
## Billing on Android and StoreKit 2 on iOS/macOS behind one GDScript API.
##
## Pass the `GodotIap` node the game already created and connected (`init_connection()`). Do not
## create a second one for OneSub: two wrappers would both receive every purchase.
##
## [codeblock]
## OneSub.use_adapter(OneSubGodotIapAdapter.new($GodotIap))
## OneSub.track_purchase("remove_ads")
## $GodotIap.request_purchase(props)   # the game builds props as usual
## [/codeblock]
##
## Keys read (godot-iap purchase dictionary, camelCase): `productId`, `purchaseToken` (Google Play
## token on Android; StoreKit 2 `jwsRepresentation` on Apple, falling back to the transaction ID
## when there is no JWS — OneSubClient rejects that locally), `transactionId` / `id`,
## `purchaseState`, `store`.

var iap: Object


func _init(godot_iap: Object) -> void:
	iap = godot_iap


func attach(host: Node) -> void:
	super.attach(host)
	if iap == null:
		push_error("[onesub] OneSubGodotIapAdapter needs the GodotIap node.")
		return
	if not iap.purchase_updated.is_connected(_on_purchase_updated):
		iap.purchase_updated.connect(_on_purchase_updated)
	if not iap.purchase_error.is_connected(_on_purchase_error):
		iap.purchase_error.connect(_on_purchase_error)


func detach() -> void:
	if iap != null:
		if iap.purchase_updated.is_connected(_on_purchase_updated):
			iap.purchase_updated.disconnect(_on_purchase_updated)
		if iap.purchase_error.is_connected(_on_purchase_error):
			iap.purchase_error.disconnect(_on_purchase_error)
	super.detach()


func finish(purchase: Dictionary, product_type: String) -> void:
	var raw = purchase.get("raw")
	if iap == null or not raw is Dictionary:
		return
	var outcome = await iap.finish_transaction_dict(raw, product_type == "consumable")
	if outcome != null and "success" in outcome and not outcome.success:
		push_warning("[onesub] godot-iap could not finish %s; the store will deliver it again."
			% purchase.get("product_id", ""))


func fetch_owned() -> Dictionary:
	if iap == null:
		return {"ok": false, "error": "GodotIap node is missing."}
	# The *_result variant, not get_available_purchases(): that one turns a store failure into an
	# empty list, which would wrongly read as "the player owns nothing".
	var answer = await iap.get_available_purchases_result()
	if not answer is Dictionary or not answer.get("success", false):
		var message := "godot-iap could not list purchases."
		if answer is Dictionary:
			message = _string(answer.get("error", message))
		return {"ok": false, "error": message}
	var purchases: Array = []
	for item in answer.get("purchases", []):
		if item is Dictionary:
			var normalized := normalize(item)
			if not normalized.is_empty():
				purchases.append(normalized)
	return {"ok": true, "purchases": purchases}


## Converts one godot-iap purchase Dictionary to OneSub's shape. Empty when it is unusable.
static func normalize(source: Dictionary) -> Dictionary:
	var purchase := source
	# Android delivers the canonical OpenIAP purchase as a JSON string inside the dictionary.
	var purchase_json = source.get("purchaseJson")
	if purchase_json is String and not purchase_json.is_empty():
		var parsed = JSON.parse_string(purchase_json)
		if parsed is Dictionary:
			purchase = parsed

	var product_id := _string(purchase.get("productId"))
	if product_id.is_empty():
		return {}
	var store_value = purchase.get("store")
	var store := _string(store_value).to_lower()
	if store_value is int or store_value is float:
		# IapStore enum: 0 unknown, 1 apple, 2 google, 3 horizon, 4 amazon.
		store = ["unknown", "apple", "google", "horizon", "amazon"][clampi(int(store_value), 0, 4)]
	var platform := ""
	if store == "apple" or store == "google":
		platform = store
	elif store.is_empty() or store == "unknown":
		platform = "apple" if OS.get_name() in ["iOS", "macOS"] else "google"
	else:
		# e.g. Meta Horizon: onesub has no validator for it.
		return {}

	var receipt := _string(purchase.get("purchaseToken"))
	if receipt.is_empty():
		receipt = _string(purchase.get("purchaseTokenAndroid"))
	var transaction_id := _string(purchase.get("transactionId"))
	if transaction_id.is_empty():
		transaction_id = _string(purchase.get("id"))
	var state = purchase.get("purchaseState")
	var pending: bool = (state is String and state.to_lower() == "pending") \
		or (state is int and state == 0) or (state is float and int(state) == 0)

	return {
		"product_id": product_id,
		"receipt": receipt,
		"transaction_id": transaction_id,
		"platform": platform,
		"pending": pending,
		# The canonical purchase: finish_transaction_dict() needs its productId / transactionId.
		"raw": purchase,
	}


func _on_purchase_updated(purchase: Dictionary) -> void:
	var normalized := normalize(purchase)
	if normalized.is_empty():
		_emit_error(_string(purchase.get("productId")),
			"godot-iap reported a purchase onesub cannot validate (store: %s)."
			% _string(purchase.get("store", "unknown")))
		return
	_emit_purchase(normalized)


func _on_purchase_error(error: Dictionary) -> void:
	var product_id := _string(error.get("productId", error.get("sku", "")))
	var message := _string(error.get("message", error.get("error", "Purchase failed.")))
	var code := _string(error.get("code"))
	_emit_error(product_id, message if code.is_empty() else "%s: %s" % [code, message])
