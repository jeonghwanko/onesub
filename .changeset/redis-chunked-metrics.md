---
"@onesub/server": patch
---

The built-in in-memory and Redis stores now implement the optional `aggregate*` store methods, so `/onesub/metrics/*` no longer builds one array of every record for them. The in-memory store reduces its maps in place. The Redis store still reads every record, but it streams them in `MGET` batches of 500 instead of issuing one `MGET` over the whole keyspace, which held the Redis event loop for the entire reply. `RedisSubscriptionStore.listAll()`, `RedisPurchaseStore.listAll()` and the filtered admin listing use the same chunked read. Responses are unchanged.

Behavior note: metrics on these stores now come from the `aggregate*` methods, not `listAll()`. A host that subclasses a built-in store and overrides only `listAll()` will no longer see that override reflected in metrics. Custom stores without the methods still use the `listAll()` fallback.
