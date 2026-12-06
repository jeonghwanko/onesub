class_name OneSubStoreKit2IosAdapter
extends OneSubAdapter

## Adapter for hrk4649/godot_ios_plugin_iap, a StoreKit 2 iOS plugin exposed as the
## `IOSInAppPurchase` engine singleton (one `request(name, data)` method, one
## `response(name, data)` signal). Pairs with OneSubGooglePlayBillingAdapter for games that use
## separate plugins per store.
##
## [codeblock]
## if Engine.has_singleton("IOSInAppPurchase"):
##     OneSub.use_adapter(OneSubStoreKit2IosAdapter.new(Engine.get_singleton("IOSInAppPurchase")))
## OneSub.track_purchase("remove_ads")
## Engine.get_singleton("IOSInAppPurchase").request("purchase", {"productID": "remove_ads"})
## [/codeblock]
##
## `attach()` turns the plugin's auto-finish OFF before starting its update task, so a transaction
## is finished only after onesub validated it, then replays unfinished transactions. Do not call
## `setAutoFinish` yourself afterwards.
##
## Keys read (plugin `SwiftClass.swift`): `"purchase"` responses carry `result` (`success`,
## `pending`, `userCancelled`, `unverified`, `revoked`, `error`), `productID`, `transactionID` and,
## for verified transactions, `jwsRepresentation`. `"transactionCurrentEntitlements"` carries
## `transactions[]` with `id`, `productID`, `jwsRepresentation`.

signal _entitlements_received(data: Dictionary)

var store: Object


func _init(ios_in_app_purchase: Object) -> void:
	store = ios_in_app_purchase


func attach(host: Node) -> void:
	super.attach(host)
	if store == null:
		push_error("[onesub] OneSubStoreKit2IosAdapter needs the IOSInAppPurchase singleton.")
		return
	if not store.is_connected("response", _on_response):
		store.connect("response", _on_response)
	store.request("setAutoFinish", {"autoFinish": false})
	store.request("startUpdateTask", {})
	store.request("proceedUnfinishedTransactions", {})


func detach() -> void:
	if store != null and store.is_connected("response", _on_response):
		store.disconnect("response", _on_response)
	super.detach()


func finish(purchase: Dictionary, _product_type: String) -> void:
	var transaction_id := _string(purchase.get("transaction_id"))
	if store != null and not transaction_id.is_empty():
		store.request("finishTransaction", {"transactionID": transaction_id})


func fetch_owned() -> Dictionary:
	if store == null:
		return {"ok": false, "error": "IOSInAppPurchase singleton is missing."}
	# Unfinished transactions (consumables included, which currentEntitlements never lists) come
	# back as "purchase" responses and are validated as new purchases.
	store.request("proceedUnfinishedTransactions", {})
	store.request("transactionCurrentEntitlements", {})
	var data: Dictionary = await _entitlements_received
	if _string(data.get("result")) != "success":
		return {"ok": false, "error": _string(data.get("error", "StoreKit could not list entitlements."))}
	var purchases: Array = []
	for transaction in data.get("transactions", []):
		if not transaction is Dictionary:
			continue
		var product_id := _string(transaction.get("productID"))
		var jws := _string(transaction.get("jwsRepresentation"))
		# Unverified transactions come without a JWS; onesub could not check them anyway.
		if product_id.is_empty() or jws.is_empty():
			continue
		purchases.append({
			"product_id": product_id,
			"receipt": jws,
			"transaction_id": _string(transaction.get("id")),
			"platform": "apple",
			"pending": false,
			"raw": transaction,
		})
	return {"ok": true, "purchases": purchases}


func _on_response(response_name: String, data: Dictionary) -> void:
	match response_name:
		"purchase":
			_on_purchase(data)
		"transactionCurrentEntitlements":
			_entitlements_received.emit(data)


func _on_purchase(data: Dictionary) -> void:
	var product_id := _string(data.get("productID"))
	match _string(data.get("result")):
		"success":
			_emit_purchase({
				"product_id": product_id,
				"receipt": _string(data.get("jwsRepresentation")),
				"transaction_id": _string(data.get("transactionID")),
				"platform": "apple",
				"pending": false,
				"raw": data,
			})
		"pending":
			_emit_purchase({
				"product_id": product_id,
				"receipt": "",
				"transaction_id": "",
				"platform": "apple",
				"pending": true,
				"raw": data,
			})
		"userCancelled":
			_emit_error(product_id, "Purchase cancelled.")
		"revoked":
			# A refunded / revoked transaction. onesub learns about it from the App Store Server
			# Notification; the next status check reflects it.
			pass
		_:
			_emit_error(product_id, _string(data.get("error", "StoreKit purchase failed (%s)."
				% _string(data.get("result")))))
