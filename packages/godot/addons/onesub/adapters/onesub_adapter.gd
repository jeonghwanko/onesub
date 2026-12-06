class_name OneSubAdapter
extends RefCounted

## Base class for store adapters. An adapter wraps a billing plugin the game already uses: it
## forwards each purchase to `OneSub.handle_purchase()` in this normalized shape
##
##     {
##         "product_id": String,
##         "receipt": String,          # Google purchase token, or Apple StoreKit 2 JWS
##         "transaction_id": String,   # dedupe key; may be empty
##         "platform": "google" | "apple",
##         "pending": bool,            # waiting on payment / approval: not validated, not finished
##         "raw": Variant,             # the plugin's own payload, for finish()
##     }
##
## and finishes a purchase only when OneSub asks it to. Extend this to support another plugin.

var onesub: Node


## Connect to the plugin's signals. Called by `OneSub.use_adapter()`.
func attach(host: Node) -> void:
	onesub = host


## Disconnect from the plugin's signals.
func detach() -> void:
	onesub = null


## Acknowledge, consume or finish `purchase` (the normalized Dictionary). Called only after onesub
## returned an entitled result. May be a coroutine.
func finish(_purchase: Dictionary, _product_type: String) -> void:
	pass


## List what the store still holds. Return `{"ok": true, "purchases": [normalized...]}` only when
## the store actually answered; return `{"ok": false, "error": String}` otherwise, so a failure is
## never mistaken for "owns nothing". May be a coroutine.
func fetch_owned() -> Dictionary:
	return {"ok": false, "error": "%s cannot list purchases." % get_script().resource_path.get_file()}


func _emit_purchase(purchase: Dictionary) -> void:
	if onesub != null:
		onesub.handle_purchase(purchase, true)


func _emit_error(product_id: String, message: String) -> void:
	if onesub != null:
		onesub.handle_store_error(product_id, message)


static func _string(value: Variant) -> String:
	return value if value is String else ("" if value == null else str(value))
