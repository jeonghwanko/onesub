---
"@onesub/server": patch
---

Fix `@onesub/server` for CommonJS hosts. `require('@onesub/server')` no longer fails with `ERR_REQUIRE_ESM` on Node 20.0–20.18 and 22.0–22.11, and TypeScript projects that compile to CommonJS with `module: node16` no longer get TS1479.
