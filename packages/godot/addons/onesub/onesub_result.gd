class_name OneSubResult
extends RefCounted

## Outcome of one validation request. Mirrors the Unity Core `OneSubValidationResult`.
##
## `entitlement()` is the value a game should act on. `UNKNOWN` means onesub never answered
## (offline, timeout, 5xx, misconfiguration), so the caller must keep whatever entitlement it had
## cached instead of revoking a paid subscription.

enum Entitlement { UNKNOWN, ENTITLED, NOT_ENTITLED }

# Codes raised by the client itself, before onesub ever saw the receipt.
const ERROR_NOT_CONFIGURED := "ONESUB_NOT_CONFIGURED"
const ERROR_USER_ID_REQUIRED := "USER_ID_REQUIRED"
const ERROR_NO_RECEIPT_DATA := "NO_RECEIPT_DATA"
const ERROR_NETWORK := "NETWORK_ERROR"
const ERROR_INVALID_RESPONSE := "INVALID_SERVER_RESPONSE"

const _CLIENT_ERRORS := [
	ERROR_NOT_CONFIGURED,
	ERROR_USER_ID_REQUIRED,
	ERROR_NO_RECEIPT_DATA,
	ERROR_NETWORK,
	ERROR_INVALID_RESPONSE,
]

var valid: bool = false
## The `subscription` object from `/onesub/validate`, or an empty Dictionary.
var subscription: Dictionary = {}
## The `purchase` object from `/onesub/purchase/validate`, or an empty Dictionary.
var purchase: Dictionary = {}
var action: String = ""
var error: String = ""
var error_code: String = ""


static func failure(code: String, message: String) -> OneSubResult:
	var result := OneSubResult.new()
	result.valid = false
	result.error_code = code
	result.error = message
	return result


## Builds a result from a decoded server response. Returns null when the body is not a response.
static func from_response(body: Variant) -> OneSubResult:
	if not body is Dictionary or not (body.has("valid") or body.has("errorCode")):
		return null
	var result := OneSubResult.new()
	result.valid = body.get("valid") == true
	var sub = body.get("subscription")
	result.subscription = sub if sub is Dictionary else {}
	var pur = body.get("purchase")
	result.purchase = pur if pur is Dictionary else {}
	result.action = _string(body.get("action"))
	result.error = _string(body.get("error"))
	result.error_code = _string(body.get("errorCode"))
	return result


func is_entitled() -> bool:
	if not valid:
		return false
	if subscription.is_empty():
		return true
	var status := _string(subscription.get("status"))
	return status == "active" or status == "grace_period"


## True when onesub actually answered. A transport or configuration failure is not an answer, so
## it must never be read as "the user is not entitled".
func is_authoritative() -> bool:
	return not _CLIENT_ERRORS.has(error_code)


func entitlement() -> Entitlement:
	if not is_authoritative():
		return Entitlement.UNKNOWN
	return Entitlement.ENTITLED if is_entitled() else Entitlement.NOT_ENTITLED


static func _string(value: Variant) -> String:
	return value if value is String else ""
