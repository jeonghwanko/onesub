class_name OneSubClient
extends RefCounted

## Posts one receipt to a OneSub server and turns the answer into a [OneSubResult].
## Port of the Unity Core `OneSubClient`; keep the two in step.

const PRODUCT_TYPES := ["consumable", "non_consumable", "subscription"]
const PLATFORMS := ["apple", "google"]

var server_url: String = ""
## Sent as `appId` so one server can host several games. A Google purchase token does not name
## its app, so without this a shared server falls back to its default app.
var app_id: String = ""
var timeout_seconds: float = 15.0

# HTTPRequest is a Node, so requests run under this host node (the OneSub autoload).
var _host: Node


func _init(host: Node, url: String = "", app: String = "") -> void:
	_host = host
	server_url = normalize_server_url(url)
	app_id = app.strip_edges()


static func normalize_server_url(value: String) -> String:
	var url := value.strip_edges()
	while url.ends_with("/"):
		url = url.substr(0, url.length() - 1)
	return url


## Returns an empty String when the URL is usable, otherwise the reason it is not.
static func validate_server_url(value: String) -> String:
	var url := normalize_server_url(value)
	var scheme_end := url.find("://")
	if scheme_end <= 0:
		return "OneSub server URL must be an absolute HTTP or HTTPS URL."
	var scheme := url.substr(0, scheme_end).to_lower()
	if scheme != "http" and scheme != "https":
		return "OneSub server URL must be an absolute HTTP or HTTPS URL."
	var rest := url.substr(scheme_end + 3)
	var authority := rest.split("/", false, 1)[0] if not rest.is_empty() else ""
	if authority.is_empty():
		return "OneSub server URL must be an absolute HTTP or HTTPS URL."
	if authority.contains("@"):
		return "OneSub server URL must not contain credentials."
	if url.contains("?") or url.contains("#"):
		return "OneSub server URL must not contain a query string or fragment."
	return ""


## Only a rejection aimed at the receipt itself is a verdict. Timeouts, 5xx, throttling and auth
## problems are the server's or the network's fault, not the player's, and must stay
## non-authoritative so a live subscription is never revoked because the server was unreachable.
static func is_receipt_verdict(status_code: int) -> bool:
	if status_code < 400 or status_code >= 500:
		return false
	return status_code != 401 and status_code != 403 and status_code != 408 and status_code != 429


## Apple receipts must be StoreKit 2 JWS (`header.payload.signature`). StoreKit 1 app receipts and
## bare transaction IDs are rejected locally: the server would answer them with a 4xx, which would
## read as a verdict against a purchase that may well be valid.
static func looks_like_jws(value: String) -> bool:
	var parts := value.split(".")
	if parts.size() != 3:
		return false
	for part in parts:
		if part.is_empty():
			return false
	return true


## Validates one receipt. `platform` is "apple" or "google"; `product_type` is "consumable",
## "non_consumable" or "subscription". Always returns a result, never null.
func validate(
	platform: String,
	receipt: String,
	user_id: String,
	product_id: String,
	product_type: String
) -> OneSubResult:
	if server_url.is_empty():
		return OneSubResult.failure(OneSubResult.ERROR_NOT_CONFIGURED, "onesub server URL is empty.")
	if _host == null or not _host.is_inside_tree():
		return OneSubResult.failure(
			OneSubResult.ERROR_NOT_CONFIGURED, "OneSubClient needs a host node inside the scene tree.")
	if not PLATFORMS.has(platform):
		return OneSubResult.failure(
			OneSubResult.ERROR_NOT_CONFIGURED, "Unknown platform '%s'." % platform)
	if not PRODUCT_TYPES.has(product_type):
		return OneSubResult.failure(
			OneSubResult.ERROR_NOT_CONFIGURED, "Unknown product type '%s'." % product_type)
	if user_id.strip_edges().is_empty():
		return OneSubResult.failure(
			OneSubResult.ERROR_USER_ID_REQUIRED, "A stable signed-in user ID is required.")
	if receipt.strip_edges().is_empty():
		return OneSubResult.failure(
			OneSubResult.ERROR_NO_RECEIPT_DATA, "The store returned no receipt or purchase token.")
	if platform == "apple" and not looks_like_jws(receipt):
		return OneSubResult.failure(
			OneSubResult.ERROR_NO_RECEIPT_DATA,
			"Apple purchases need a StoreKit 2 JWS signed transaction; this store plugin gave none.")

	var payload := {
		"platform": platform,
		"receipt": receipt,
		"userId": user_id,
		"productId": product_id,
	}
	if not app_id.is_empty():
		payload["appId"] = app_id
	var path := "/onesub/validate"
	if product_type != "subscription":
		path = "/onesub/purchase/validate"
		payload["type"] = product_type

	var request := HTTPRequest.new()
	request.timeout = timeout_seconds
	_host.add_child(request)
	var error := request.request(
		server_url + path,
		PackedStringArray(["Content-Type: application/json"]),
		HTTPClient.METHOD_POST,
		JSON.stringify(payload))
	if error != OK:
		request.queue_free()
		return OneSubResult.failure(
			OneSubResult.ERROR_NETWORK, "Could not start the request (error %d)." % error)

	# [result, response_code, headers, body]
	var response: Array = await request.request_completed
	request.queue_free()

	var transport: int = response[0]
	var status_code: int = response[1]
	var body_text: String = (response[3] as PackedByteArray).get_string_from_utf8()

	if transport != HTTPRequest.RESULT_SUCCESS:
		return OneSubResult.failure(
			OneSubResult.ERROR_NETWORK, "Request failed (HTTPRequest result %d)." % transport)

	if status_code >= 200 and status_code < 300:
		var parsed := OneSubResult.from_response(_parse_json(body_text))
		if parsed == null:
			return OneSubResult.failure(
				OneSubResult.ERROR_INVALID_RESPONSE, "onesub returned an invalid or empty response.")
		return parsed

	if is_receipt_verdict(status_code):
		var verdict := OneSubResult.from_response(_parse_json(body_text))
		if verdict != null:
			return verdict

	return OneSubResult.failure(
		OneSubResult.ERROR_NETWORK,
		body_text if not body_text.is_empty() else "onesub answered HTTP %d." % status_code)


static func _parse_json(text: String) -> Variant:
	if text.strip_edges().is_empty():
		return null
	var json := JSON.new()
	if json.parse(text) != OK:
		return null
	return json.data
