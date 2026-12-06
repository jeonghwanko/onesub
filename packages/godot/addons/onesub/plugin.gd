@tool
extends EditorPlugin

## Registers the `OneSub` autoload when the addon is enabled in Project Settings > Plugins.

const AUTOLOAD_NAME := "OneSub"
const AUTOLOAD_PATH := "res://addons/onesub/onesub.gd"


func _enable_plugin() -> void:
	add_autoload_singleton(AUTOLOAD_NAME, AUTOLOAD_PATH)


func _disable_plugin() -> void:
	remove_autoload_singleton(AUTOLOAD_NAME)
