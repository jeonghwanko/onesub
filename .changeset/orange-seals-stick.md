---
"@onesub/server": patch
---

Fix `require('@onesub/server')` failing with `ERR_REQUIRE_ESM` on Node 20.0–20.18 and 22.0–22.11. The CommonJS build no longer loads ES-module-only packages with `require()`.
