extends Node

## Headless test runner for the OneSub Godot addon. See docs/TESTING.md -> "Godot Tests".
##
## Unit tests need nothing. The client and adapter suites validate through a real `onesub dev`
## server (mock providers) at ONESUB_GODOT_TEST_SERVER, default http://127.0.0.1:4100. Use
## 127.0.0.1, not localhost: the dev server binds IPv4 only and Godot does not fall back from ::1.
## Without a reachable server those suites are skipped (exit 0) unless
## ONESUB_GODOT_REQUIRE_SERVER=1, which turns the skip into a failure.

var SERVER := OS.get_environment("ONESUB_GODOT_TEST_SERVER") \
	if OS.has_environment("ONESUB_GODOT_TEST_SERVER") else "http://127.0.0.1:4100"
const PRODUCTS := {
	"coins_100": "consumable",
	"remove_ads": "non_consumable",
	"pro_monthly": "subscription",
}

var failures := 0
var passes := 0
var events: Array = []


# ---------------------------------------------------------------- fakes

class FakeVoidResult extends RefCounted:
	var success := true


class FakeGodotIap extends Node:
	signal purchase_updated(purchase: Dictionary)
	signal purchase_error(error: Dictionary)
	var finished: Array = []
	var available: Dictionary = {"success": true, "purchases": []}

	func finish_transaction_dict(purchase: Dictionary, is_consumable: bool) -> Variant:
		await get_tree().process_frame
		finished.append([purchase.get("productId", ""), is_consumable])
		return FakeVoidResult.new()

	func get_available_purchases_result(_options = null) -> Dictionary:
		await get_tree().process_frame
		return available


class FakeBillingClient extends Node:
	signal on_purchase_updated(response: Dictionary)
	signal query_purchases_response(response: Dictionary)
	var ready_state := true
	var consumed: Array = []
	var acknowledged: Array = []
	var queried: Array = []
	var query_answers: Dictionary = {0: {"response_code": 0, "purchases": []}, 1: {"response_code": 0, "purchases": []}}

	func is_ready() -> bool:
		return ready_state

	func query_purchases(product_type: int, _include_suspended := false) -> void:
		queried.append(product_type)
		query_purchases_response.emit.call_deferred(query_answers[product_type])

	func consume_purchase(token: String) -> void:
		consumed.append(token)

	func acknowledge_purchase(token: String) -> void:
		acknowledged.append(token)


class FakeIosStore extends Object:
	signal response(response_name: String, data: Dictionary)
	var requests: Array = []
	var entitlements: Array = []

	func request(request_name: String, data: Dictionary) -> int:
		requests.append([request_name, data])
		if request_name == "transactionCurrentEntitlements":
			response.emit.call_deferred(request_name,
				{"request": request_name, "result": "success", "transactions": entitlements})
		return 0


# ---------------------------------------------------------------- harness

func _ready() -> void:
	OneSub.purchase_succeeded.connect(func(p, r): events.append(["succeeded", p, r]))
	OneSub.purchase_restored.connect(func(p, r): events.append(["restored", p, r]))
	OneSub.purchase_failed.connect(func(p, m): events.append(["failed", p, m]))
	OneSub.validation_failed.connect(func(p, m): events.append(["validation_failed", p, m]))
	OneSub.purchase_pending.connect(func(p): events.append(["pending", p]))
	OneSub.subscription_changed.connect(func(p, e): events.append(["subscription", p, e]))

	test_unit()
	if await server_reachable():
		await test_client_integration()
		await test_godot_iap_adapter()
		await test_google_play_adapter()
		await test_storekit2_adapter()
	elif OS.get_environment("ONESUB_GODOT_REQUIRE_SERVER") == "1":
		check(false, "onesub dev reachable at %s (ONESUB_GODOT_REQUIRE_SERVER=1)" % SERVER)
	else:
		print("\nSKIP client and adapter suites: no onesub dev at %s" % SERVER)
		print("     start one with: node packages/cli/dist/index.js dev --port 4100")

	print("\n==== %d passed, %d failed ====" % [passes, failures])
	get_tree().quit(1 if failures > 0 else 0)


func server_reachable() -> bool:
	var request := HTTPRequest.new()
	request.timeout = 3.0
	add_child(request)
	if request.request(SERVER + "/health") != OK:
		request.queue_free()
		return false
	var response: Array = await request.request_completed
	request.queue_free()
	return response[0] == HTTPRequest.RESULT_SUCCESS and response[1] == 200


func check(condition: bool, label: String) -> void:
	if condition:
		passes += 1
		print("  ok   ", label)
	else:
		failures += 1
		print("  FAIL ", label)


func configure(url := SERVER) -> void:
	var err := OneSub.configure({"server_url": url, "products": PRODUCTS, "user_id": func(): return "u_godot"})
	check(err == "", "configure(%s) ok" % url)


## Waits until an event of `kind` (optionally for product) appears, or times out.
func wait_event(kind: String, product := "", timeout := 5.0) -> Array:
	var deadline := Time.get_ticks_msec() + int(timeout * 1000)
	while Time.get_ticks_msec() < deadline:
		for e in events:
			if e[0] == kind and (product == "" or e[1] == product):
				return e
		await get_tree().process_frame
	return []


func settle(frames := 30) -> void:
	for i in frames:
		await get_tree().process_frame


func has_event(kind: String, product := "") -> bool:
	for e in events:
		if e[0] == kind and (product == "" or e[1] == product):
			return true
	return false


# ---------------------------------------------------------------- tests

func test_unit() -> void:
	print("\n[unit]")
	check(OneSubClient.is_receipt_verdict(422), "422 is a verdict")
	check(OneSubClient.is_receipt_verdict(400), "400 is a verdict")
	for code in [200, 401, 403, 408, 429, 500, 503, 0]:
		check(not OneSubClient.is_receipt_verdict(code), "%d is not a verdict" % code)
	check(OneSubClient.looks_like_jws("a.b.c"), "a.b.c looks like JWS")
	check(not OneSubClient.looks_like_jws("2000000902286324"), "transaction id is not JWS")
	check(not OneSubClient.looks_like_jws("a..c"), "empty segment is not JWS")
	check(OneSubClient.validate_server_url("https://api.example.com/") == "", "https URL valid")
	check(OneSubClient.validate_server_url("http://localhost:4100") == "", "localhost URL valid")
	check(OneSubClient.validate_server_url("ftp://x") != "", "ftp rejected")
	check(OneSubClient.validate_server_url("api.example.com") != "", "schemeless rejected")
	check(OneSubClient.validate_server_url("https://u:p@x.com") != "", "credentials rejected")
	check(OneSubClient.validate_server_url("https://x.com?a=1") != "", "query rejected")
	check(OneSubClient.normalize_server_url(" https://x.com// ") == "https://x.com", "URL normalized")

	var onesub_script = load("res://addons/onesub/onesub.gd")
	check(onesub_script.validate_products(PRODUCTS) == "", "valid products accepted")
	check(onesub_script.validate_products({}) != "", "empty products rejected")
	check(onesub_script.validate_products({" x": "consumable"}) != "", "whitespace id rejected")
	check(onesub_script.validate_products({"x": "lifetime"}) != "", "bad type rejected")
	check(OneSub.configure({"server_url": SERVER, "products": PRODUCTS}) != "", "missing user_id rejected")

	var active := OneSubResult.from_response({"valid": true, "subscription": {"status": "active"}})
	check(active.entitlement() == OneSubResult.Entitlement.ENTITLED, "active subscription entitled")
	var grace := OneSubResult.from_response({"valid": true, "subscription": {"status": "grace_period"}})
	check(grace.is_entitled(), "grace period entitled")
	var expired := OneSubResult.from_response({"valid": true, "subscription": {"status": "expired"}})
	check(expired.entitlement() == OneSubResult.Entitlement.NOT_ENTITLED, "expired not entitled")
	var purchase := OneSubResult.from_response({"valid": true, "purchase": {"transactionId": "t"}, "action": "new"})
	check(purchase.is_entitled() and purchase.action == "new", "purchase entitled, action new")
	var rejected := OneSubResult.from_response({"error": "x", "errorCode": "RECEIPT_VALIDATION_FAILED"})
	check(rejected != null and rejected.entitlement() == OneSubResult.Entitlement.NOT_ENTITLED,
		"errorCode-only body is a NOT_ENTITLED verdict")
	check(OneSubResult.from_response("garbage") == null, "non-dict body -> null")
	check(OneSubResult.from_response({"foo": 1}) == null, "unrelated dict -> null")
	var net := OneSubResult.failure(OneSubResult.ERROR_NETWORK, "x")
	check(net.entitlement() == OneSubResult.Entitlement.UNKNOWN, "network failure UNKNOWN")

	var gi := OneSubGodotIapAdapter.normalize({"productId": "p", "purchaseToken": "tok",
		"transactionId": "t1", "purchaseState": "purchased", "store": "google"})
	check(gi.platform == "google" and gi.receipt == "tok" and not gi.pending, "godot-iap normalize google")
	var gij := OneSubGodotIapAdapter.normalize({"purchaseJson": JSON.stringify({"productId": "q",
		"purchaseToken": "a.b.c", "id": "9", "purchaseState": "pending", "store": "apple"})})
	check(gij.product_id == "q" and gij.platform == "apple" and gij.pending and gij.transaction_id == "9"
		and gij.raw.get("productId") == "q", "godot-iap normalize purchaseJson + pending + canonical raw")
	var gis := OneSubGodotIapAdapter.normalize({"productId": "p", "purchaseToken": "t", "store": 2})
	check(gis.platform == "google", "godot-iap int store enum")
	check(OneSubGodotIapAdapter.normalize({"productId": "p", "store": "horizon"}).is_empty(), "horizon skipped")
	var gp := OneSubGooglePlayBillingAdapter.normalize({"product_ids": ["remove_ads"],
		"purchase_token": "tok", "purchase_state": 2})
	check(gp.product_id == "remove_ads" and gp.pending, "google normalize pending")
	check(OneSubGooglePlayBillingAdapter.normalize({"purchase_token": "x"}).is_empty(), "google no product -> empty")


func test_client_integration() -> void:
	print("\n[client vs onesub dev]")
	configure()
	var r := await OneSub.validate_receipt("google", "MOCK_VALID_godot_sub", "pro_monthly")
	check(r.entitlement() == OneSubResult.Entitlement.ENTITLED, "google sub MOCK_VALID -> ENTITLED (%s)" % r.error_code)
	r = await OneSub.validate_receipt("google", "MOCK_INVALID_godot", "pro_monthly")
	check(r.entitlement() == OneSubResult.Entitlement.NOT_ENTITLED and r.error_code == "RECEIPT_VALIDATION_FAILED",
		"MOCK_INVALID -> NOT_ENTITLED verdict (%s)" % r.error_code)
	r = await OneSub.validate_receipt("google", "MOCK_NETWORK_ERROR_godot", "pro_monthly")
	check(r.entitlement() == OneSubResult.Entitlement.UNKNOWN, "503 -> UNKNOWN (%s)" % r.error_code)
	r = await OneSub.validate_receipt("google", "MOCK_VALID_godot_coin", "coins_100")
	check(r.is_entitled() and r.action == "new" and str(r.purchase.get("transactionId", "")) != "",
		"consumable -> new with transactionId")
	r = await OneSub.validate_receipt("google", "MOCK_VALID_godot_coin", "coins_100")
	check(r.is_entitled() and r.action == "restored", "same consumable again -> restored")
	r = await OneSub.validate_receipt("apple", "2000000902286324", "pro_monthly")
	check(r.error_code == "NO_RECEIPT_DATA" and r.entitlement() == OneSubResult.Entitlement.UNKNOWN,
		"apple non-JWS stopped locally, UNKNOWN")
	r = await OneSub.validate_receipt("apple", "MOCK_VALID_godot.a.b", "pro_monthly")
	check(r.entitlement() == OneSubResult.Entitlement.ENTITLED, "apple JWS-shaped mock -> ENTITLED (%s)" % r.error_code)
	r = await OneSub.validate_receipt("google", "MOCK_VALID_x", "unknown_product")
	check(r.error_code == "ONESUB_NOT_CONFIGURED", "unknown product rejected locally")

	OneSub.configure({"server_url": SERVER, "app_id": "com.example.other", "products": PRODUCTS,
		"user_id": func(): return "u_godot"})
	r = await OneSub.validate_receipt("google", "MOCK_VALID_godot_app", "pro_monthly")
	check(r.entitlement() == OneSubResult.Entitlement.UNKNOWN, "unhosted app_id (500) -> UNKNOWN (%s)" % r.error_code)

	OneSub.configure({"server_url": SERVER, "products": PRODUCTS, "user_id": func(): return ""})
	r = await OneSub.validate_receipt("google", "MOCK_VALID_godot", "pro_monthly")
	check(r.error_code == "USER_ID_REQUIRED", "empty user id -> USER_ID_REQUIRED")

	configure("http://127.0.0.1:4199")
	r = await OneSub.validate_receipt("google", "MOCK_VALID_godot", "pro_monthly")
	check(r.entitlement() == OneSubResult.Entitlement.UNKNOWN and r.error_code == "NETWORK_ERROR",
		"unreachable server -> UNKNOWN NETWORK_ERROR")


func test_godot_iap_adapter() -> void:
	print("\n[godot-iap adapter]")
	configure()
	var iap := FakeGodotIap.new()
	add_child(iap)
	OneSub.use_adapter(OneSubGodotIapAdapter.new(iap))

	events.clear()
	OneSub.track_purchase("coins_100")
	iap.purchase_updated.emit({"productId": "coins_100", "purchaseToken": "MOCK_VALID_iap_c1",
		"transactionId": "iap-t1", "purchaseState": "purchased", "store": "google"})
	var e := await wait_event("succeeded", "coins_100")
	check(not e.is_empty() and e[2].action == "new", "purchase_succeeded for tracked consumable")
	await settle()
	check(iap.finished.size() == 1 and iap.finished[0] == ["coins_100", true], "finished as consumable after validation")

	events.clear()
	OneSub.track_purchase("remove_ads")
	iap.purchase_updated.emit({"productId": "remove_ads", "purchaseToken": "MOCK_INVALID_iap",
		"transactionId": "iap-t2", "purchaseState": "purchased", "store": "google"})
	e = await wait_event("failed", "remove_ads")
	check(not e.is_empty(), "rejected receipt -> purchase_failed (tracked)")
	await settle()
	check(iap.finished.size() == 1, "rejected purchase NOT finished")

	events.clear()
	iap.purchase_updated.emit({"productId": "remove_ads", "purchaseToken": "MOCK_NETWORK_ERROR_iap",
		"transactionId": "iap-t3", "purchaseState": "purchased", "store": "google"})
	e = await wait_event("validation_failed", "remove_ads")
	check(not e.is_empty() and not has_event("failed"), "untracked failure -> validation_failed only")
	check(iap.finished.size() == 1, "server outage purchase NOT finished")

	events.clear()
	iap.purchase_updated.emit({"productId": "pro_monthly", "purchaseToken": "MOCK_VALID_p",
		"transactionId": "iap-t4", "purchaseState": "pending", "store": "google"})
	e = await wait_event("pending", "pro_monthly")
	check(not e.is_empty() and iap.finished.size() == 1, "pending -> purchase_pending, not finished")

	events.clear()
	OneSub.track_purchase("remove_ads")
	iap.purchase_updated.emit({"productId": "remove_ads", "purchaseToken": "2000000999",
		"transactionId": "2000000999", "purchaseState": "purchased", "store": "apple"})
	e = await wait_event("failed", "remove_ads")
	check(not e.is_empty() and "JWS" in str(e[2]), "apple without JWS -> purchase_failed locally")

	events.clear()
	OneSub.track_purchase("coins_100")
	iap.purchase_error.emit({"code": "user-cancelled", "message": "User cancelled"})
	e = await wait_event("failed", "coins_100")
	check(not e.is_empty(), "error without productId attributed to the one tracked purchase")

	events.clear()
	iap.available = {"success": true, "purchases": [
		{"productId": "remove_ads", "purchaseToken": "MOCK_VALID_iap_r1", "transactionId": "iap-r1",
			"purchaseState": "purchased", "store": "google"}]}
	OneSub.restore()
	e = await wait_event("restored", "remove_ads")
	check(not e.is_empty(), "restore -> purchase_restored for owned non-consumable")
	e = await wait_event("subscription", "pro_monthly")
	check(not e.is_empty() and e[2] == OneSubResult.Entitlement.NOT_ENTITLED,
		"restore: unlisted subscription -> NOT_ENTITLED")

	events.clear()
	iap.available = {"success": false, "code": "service-error", "error": "store down"}
	OneSub.restore()
	e = await wait_event("validation_failed")
	await settle()
	check(not e.is_empty() and not has_event("subscription"), "store failure on restore clears nothing")
	iap.queue_free()


func test_google_play_adapter() -> void:
	print("\n[google play billing adapter]")
	configure()
	var billing := FakeBillingClient.new()
	add_child(billing)
	OneSub.use_adapter(OneSubGooglePlayBillingAdapter.new(billing))

	events.clear()
	OneSub.track_purchase("remove_ads")
	billing.on_purchase_updated.emit({"response_code": 0, "debug_message": "", "purchases": [
		{"product_ids": ["remove_ads"], "purchase_token": "MOCK_VALID_gp1", "purchase_state": 1,
			"is_acknowledged": false}]})
	var e := await wait_event("succeeded", "remove_ads")
	await settle()
	check(not e.is_empty() and billing.acknowledged == ["MOCK_VALID_gp1"] and billing.consumed.is_empty(),
		"non-consumable validated then acknowledged")

	events.clear()
	OneSub.track_purchase("coins_100")
	billing.on_purchase_updated.emit({"response_code": 0, "purchases": [
		{"product_ids": ["coins_100"], "purchase_token": "MOCK_VALID_gp2", "purchase_state": 1}]})
	e = await wait_event("succeeded", "coins_100")
	await settle()
	check(not e.is_empty() and billing.consumed == ["MOCK_VALID_gp2"], "consumable validated then consumed")

	events.clear()
	OneSub.track_purchase("coins_100")
	billing.on_purchase_updated.emit({"response_code": 1, "debug_message": "cancel"})
	e = await wait_event("failed", "coins_100")
	check(not e.is_empty() and e[2] == "Purchase cancelled.", "user cancel -> purchase_failed")

	events.clear()
	billing.query_answers[1] = {"response_code": 0, "purchases": [
		{"product_ids": ["pro_monthly"], "purchase_token": "MOCK_VALID_gp_sub", "purchase_state": 1,
			"is_acknowledged": true}]}
	OneSub.restore()
	e = await wait_event("restored", "pro_monthly")
	await settle()
	check(billing.queried == [0, 1], "restore queried INAPP then SUBS")
	check(not e.is_empty(), "owned subscription restored")
	var sub_events := events.filter(func(x): return x[0] == "subscription")
	check(sub_events.size() == 1 and sub_events[0][2] == OneSubResult.Entitlement.ENTITLED,
		"owned subscription -> ENTITLED only, never NOT_ENTITLED")

	events.clear()
	billing.ready_state = false
	OneSub.restore()
	e = await wait_event("validation_failed", "", 2.0)
	check(not e.is_empty() and not has_event("subscription"), "disconnected billing: restore fails fast, clears nothing")
	billing.queue_free()


func test_storekit2_adapter() -> void:
	print("\n[storekit2 ios adapter]")
	configure()
	var store := FakeIosStore.new()
	OneSub.use_adapter(OneSubStoreKit2IosAdapter.new(store))
	var names := store.requests.map(func(r): return r[0])
	check(names.slice(0, 3) == ["setAutoFinish", "startUpdateTask", "proceedUnfinishedTransactions"]
		and store.requests[0][1] == {"autoFinish": false}, "auto-finish disabled before update task")

	events.clear()
	OneSub.track_purchase("remove_ads")
	store.response.emit("purchase", {"request": "purchase", "result": "success", "productID": "remove_ads",
		"transactionID": "sk-1", "jwsRepresentation": "MOCK_VALID_sk.a.b"})
	var e := await wait_event("succeeded", "remove_ads")
	await settle()
	var finishes := store.requests.filter(func(r): return r[0] == "finishTransaction")
	check(not e.is_empty() and finishes.size() == 1 and finishes[0][1] == {"transactionID": "sk-1"},
		"validated then finishTransaction(sk-1)")

	events.clear()
	OneSub.track_purchase("remove_ads")
	store.response.emit("purchase", {"result": "userCancelled", "productID": "remove_ads"})
	e = await wait_event("failed", "remove_ads")
	check(not e.is_empty(), "userCancelled -> purchase_failed")

	events.clear()
	store.entitlements = [{"id": "sk-2", "productID": "pro_monthly", "jwsRepresentation": "MOCK_VALID_sk2.a.b"},
		{"id": "sk-3", "productID": "remove_ads"}]
	OneSub.restore()
	e = await wait_event("restored", "pro_monthly")
	await settle()
	check(not e.is_empty(), "entitled subscription restored")
	check(not has_event("restored", "remove_ads"), "unverified transaction (no JWS) skipped")
	var sub_events := events.filter(func(x): return x[0] == "subscription")
	check(sub_events.size() == 1 and sub_events[0][2] == OneSubResult.Entitlement.ENTITLED,
		"subscription ENTITLED, not cleared")
	OneSub.use_adapter(null)
	store.free()
