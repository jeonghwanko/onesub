import type { SubscriptionInfo, PurchaseInfo } from '@onesub/shared';
import type {
  SubscriptionStore,
  PurchaseStore,
  ListFilteredOptions,
  ListFilteredResult,
  ActiveSubscriptionAggregate,
  MetricsRangeAggregate,
  MetricsRangeQuery,
  NonConsumablePurchaseAggregate,
} from '../store.js';
import {
  createActiveSubscriptionAccumulator,
  createNonConsumableAccumulator,
  createRangeAccumulator,
  PURCHASES_STARTED,
  rangeOptions,
  SUBSCRIPTIONS_EXPIRED,
  SUBSCRIPTIONS_STARTED,
  type MetricsAccumulator,
} from '../metrics-aggregate.js';
import type { CacheAdapter } from '../cache.js';
import type { WebhookEventStore } from '../webhook-events.js';

type IORedis = import('ioredis').Redis;

/**
 * Redis-backed subscription / purchase / cache stores.
 *
 * Uses the `ioredis` package — kept as an optional peer dependency so callers
 * who only need InMemory or Postgres pay no install cost.
 *
 *   npm install ioredis
 *
 * Usage:
 *   import Redis from 'ioredis';
 *   import {
 *     RedisSubscriptionStore,
 *     RedisPurchaseStore,
 *     RedisCacheAdapter,
 *   } from '@onesub/server';
 *
 *   const redis = new Redis(process.env.REDIS_URL!);
 *   const store = new RedisSubscriptionStore(redis);
 *   const purchaseStore = new RedisPurchaseStore(redis);
 *   const cache = new RedisCacheAdapter(redis);
 *
 *   app.use(createOneSubMiddleware({ ...config, store, purchaseStore, cache }));
 *
 * Key layout:
 *   onesub:sub:tx:<originalTransactionId>      → JSON SubscriptionInfo
 *   onesub:sub:owner:<originalTransactionId>   → userId (cheap prev-owner lookup in save(); written in the same MULTI as the record)
 *   onesub:sub:user:<userId>                   → SortedSet of originalTransactionIds, scored by updatedAt (ms)
 *   onesub:sub:all:sorted                      → SortedSet of originalTransactionIds, scored by save time (for listAll/listFiltered)
 *   onesub:purchase:tx:<transactionId>         → JSON PurchaseInfo
 *   onesub:purchase:user:<userId>              → SortedSet of transactionIds, scored by purchasedAt (ms)
 *   onesub:purchase:user_product:<u>:<p>       → Set of transactionIds (for non-consumable hasPurchased)
 *   onesub:purchase:all                        → Set of transactionIds
 *   onesub:cache:<key>                         → string with TTL (RedisCacheAdapter)
 *   onesub:webhook:event:<provider>:<id>       → "1" with TTL (RedisWebhookEventStore)
 */

const SUB_TX_PREFIX = 'onesub:sub:tx:';
const SUB_OWNER_PREFIX = 'onesub:sub:owner:';
const SUB_USER_PREFIX = 'onesub:sub:user:';
// Global sorted set (score = save timestamp ms) — enables ordered listAll and
// O(log n + limit) fast-path pagination when no secondary filters are applied.
const SUB_ALL_SORTED = 'onesub:sub:all:sorted';

const PUR_TX_PREFIX = 'onesub:purchase:tx:';
const PUR_USER_PREFIX = 'onesub:purchase:user:';
const PUR_USER_PRODUCT_PREFIX = 'onesub:purchase:user_product:';
const PUR_ALL = 'onesub:purchase:all';

/**
 * Keys per MGET when a store reads its whole keyspace (listAll, metrics,
 * filtered admin listing). One MGET over every key is a single command that
 * holds the Redis event loop for as long as it takes to assemble the entire
 * reply, and builds that reply in memory on both ends at once. Chunking bounds
 * both by this constant rather than by the table size.
 */
export const REDIS_MGET_CHUNK_SIZE = 500;

/**
 * Read JSON records for `ids` in REDIS_MGET_CHUNK_SIZE batches, preserving
 * order and skipping ids whose key has since been deleted.
 */
async function* mgetJsonChunks<T>(
  redis: IORedis,
  prefix: string,
  ids: readonly string[],
): AsyncGenerator<T[]> {
  for (let i = 0; i < ids.length; i += REDIS_MGET_CHUNK_SIZE) {
    const slice = ids.slice(i, i + REDIS_MGET_CHUNK_SIZE);
    const raws = await redis.mget(...slice.map((id) => prefix + id));
    yield raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as T);
  }
}

async function mgetJsonAll<T>(redis: IORedis, prefix: string, ids: readonly string[]): Promise<T[]> {
  const out: T[] = [];
  for await (const chunk of mgetJsonChunks<T>(redis, prefix, ids)) {
    for (const record of chunk) out.push(record);
  }
  return out;
}

/** Feed every record for `ids` through an accumulator, one chunk in memory at a time. */
async function accumulate<T, R>(
  redis: IORedis,
  prefix: string,
  ids: readonly string[],
  acc: MetricsAccumulator<T, R>,
): Promise<R> {
  for await (const chunk of mgetJsonChunks<T>(redis, prefix, ids)) {
    for (const record of chunk) acc.add(record);
  }
  return acc.result();
}

export class RedisSubscriptionStore implements SubscriptionStore {
  constructor(private readonly redis: IORedis) {}

  async save(sub: SubscriptionInfo): Promise<void> {
    const score = Date.now();
    const txKey = SUB_TX_PREFIX + sub.originalTransactionId;
    const ownerKey = SUB_OWNER_PREFIX + sub.originalTransactionId;
    const userKey = SUB_USER_PREFIX + sub.userId;

    // If this transaction was previously bound to a different userId (the
    // validate route rebinds ownership on re-validation), drop it from the
    // old user's index — otherwise both userIds would resolve the same live
    // subscription forever. The owner side-key keeps that check to a small
    // string GET on the hot path instead of a GET + JSON.parse of the full
    // record; records written before the side-key existed fall back to the
    // full record once and are backfilled by the MULTI below.
    let prevUserId: string | null = await this.redis.get(ownerKey);
    if (prevUserId === null) {
      const prevRaw = await this.redis.get(txKey);
      prevUserId = prevRaw ? (JSON.parse(prevRaw) as SubscriptionInfo).userId : null;
    }

    const pipeline = this.redis.multi();
    pipeline.set(txKey, JSON.stringify(sub));
    pipeline.set(ownerKey, sub.userId);
    if (prevUserId !== null && prevUserId !== sub.userId) {
      pipeline.zrem(SUB_USER_PREFIX + prevUserId, sub.originalTransactionId);
    }
    pipeline.zadd(userKey, score, sub.originalTransactionId);
    pipeline.zadd(SUB_ALL_SORTED, score, sub.originalTransactionId);
    await pipeline.exec();
  }

  async getByUserId(userId: string): Promise<SubscriptionInfo | null> {
    const userKey = SUB_USER_PREFIX + userId;
    // ZREVRANGE 0 0 = most-recent (highest score)
    const ids = await this.redis.zrevrange(userKey, 0, 0);
    if (ids.length === 0) return null;
    const raw = await this.redis.get(SUB_TX_PREFIX + ids[0]);
    return raw ? (JSON.parse(raw) as SubscriptionInfo) : null;
  }

  async getAllByUserId(userId: string): Promise<SubscriptionInfo[]> {
    const userKey = SUB_USER_PREFIX + userId;
    const ids = await this.redis.zrevrange(userKey, 0, -1);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(...ids.map((id) => SUB_TX_PREFIX + id));
    return raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as SubscriptionInfo);
  }

  async getByTransactionId(txId: string): Promise<SubscriptionInfo | null> {
    const raw = await this.redis.get(SUB_TX_PREFIX + txId);
    return raw ? (JSON.parse(raw) as SubscriptionInfo) : null;
  }

  async listAll(): Promise<SubscriptionInfo[]> {
    // ZREVRANGE on the sorted set gives newest-first order (vs random SMEMBERS).
    const ids = await this.redis.zrevrange(SUB_ALL_SORTED, 0, -1);
    return mgetJsonAll<SubscriptionInfo>(this.redis, SUB_TX_PREFIX, ids);
  }

  // Metrics aggregates. Redis has no GROUP BY to push into, so these still read
  // every record, but they snapshot the id list once and stream the records
  // through the shared accumulators in bounded chunks, instead of materializing
  // the whole table in one MGET reply and one array as listAll() does.

  private allSubscriptionIds(): Promise<string[]> {
    return this.redis.zrange(SUB_ALL_SORTED, 0, -1);
  }

  async aggregateActive(now: Date): Promise<ActiveSubscriptionAggregate> {
    return accumulate(
      this.redis,
      SUB_TX_PREFIX,
      await this.allSubscriptionIds(),
      createActiveSubscriptionAccumulator(now.getTime()),
    );
  }

  async aggregateStarted(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    return accumulate(
      this.redis,
      SUB_TX_PREFIX,
      await this.allSubscriptionIds(),
      createRangeAccumulator(rangeOptions(query, SUBSCRIPTIONS_STARTED)),
    );
  }

  async aggregateExpired(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    return accumulate(
      this.redis,
      SUB_TX_PREFIX,
      await this.allSubscriptionIds(),
      createRangeAccumulator(rangeOptions(query, SUBSCRIPTIONS_EXPIRED)),
    );
  }

  async listFiltered(opts: ListFilteredOptions): Promise<ListFilteredResult> {
    const limit = opts.limit ?? 50;
    const offset = opts.offset ?? 0;
    const hasSecondaryFilters = !!(opts.status || opts.productId || opts.platform);

    if (opts.userId) {
      // Per-user path — already O(log n) via per-user sorted set.
      const candidates = await this.getAllByUserId(opts.userId);
      const filtered = candidates.filter((s) => {
        if (opts.status && s.status !== opts.status) return false;
        if (opts.productId && s.productId !== opts.productId) return false;
        if (opts.platform && s.platform !== opts.platform) return false;
        return true;
      });
      return { items: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset };
    }

    if (!hasSecondaryFilters) {
      // Fast path: pure pagination with no filter — O(log n + limit) via sorted set.
      const [ids, total] = await Promise.all([
        this.redis.zrevrange(SUB_ALL_SORTED, offset, offset + limit - 1),
        this.redis.zcard(SUB_ALL_SORTED),
      ]);
      if (ids.length === 0) return { items: [], total, limit, offset };
      const raws = await this.redis.mget(...ids.map((id) => SUB_TX_PREFIX + id));
      const items = raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as SubscriptionInfo);
      return { items, total, limit, offset };
    }

    // Slow path: secondary filters require full scan. Results come in
    // newest-first order. For >100k rows pair with Postgres or Redis Stack.
    const allIds = await this.redis.zrevrange(SUB_ALL_SORTED, 0, -1);
    if (allIds.length === 0) return { items: [], total: 0, limit, offset };
    const all = await mgetJsonAll<SubscriptionInfo>(this.redis, SUB_TX_PREFIX, allIds);
    const filtered = all.filter((s) => {
      if (opts.status && s.status !== opts.status) return false;
      if (opts.productId && s.productId !== opts.productId) return false;
      if (opts.platform && s.platform !== opts.platform) return false;
      return true;
    });
    return { items: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset };
  }
}

export class RedisPurchaseStore implements PurchaseStore {
  constructor(private readonly redis: IORedis) {}

  async savePurchase(purchase: PurchaseInfo): Promise<void> {
    const txKey = PUR_TX_PREFIX + purchase.transactionId;

    // Atomically claim the transaction key with SET NX — only the first
    // writer wins, which closes the GET-then-write race where two concurrent
    // saves with different userIds could both pass a read-side owner check
    // and both index the transaction (account-binding bypass).
    const claimed = await this.redis.set(txKey, JSON.stringify(purchase), 'NX');

    if (claimed !== 'OK') {
      // Key already exists — same TRANSACTION_BELONGS_TO_OTHER_USER semantics
      // as Postgres / InMemory implementations. Without this guard a stolen
      // receipt could be re-bound to a different account.
      const existing = await this.redis.get(txKey);
      const owner = existing ? (JSON.parse(existing) as PurchaseInfo).userId : null;
      if (owner !== null && owner !== purchase.userId) {
        const err = new Error('TRANSACTION_BELONGS_TO_OTHER_USER') as Error & { code?: string };
        err.code = 'TRANSACTION_BELONGS_TO_OTHER_USER';
        throw err;
      }
      // Same user: fall through to the index writes below instead of returning.
      // They are idempotent (zadd/sadd), and skipping them would make a crash
      // between the SET NX and the pipeline permanent — the tx key would exist
      // with no indexes and no retry could ever backfill them.
    }

    const score = Date.parse(purchase.purchasedAt) || Date.now();
    const pipeline = this.redis.multi();
    pipeline.zadd(PUR_USER_PREFIX + purchase.userId, score, purchase.transactionId);
    pipeline.sadd(PUR_USER_PRODUCT_PREFIX + purchase.userId + ':' + purchase.productId, purchase.transactionId);
    pipeline.sadd(PUR_ALL, purchase.transactionId);
    await pipeline.exec();
  }

  async getPurchasesByUserId(userId: string): Promise<PurchaseInfo[]> {
    const ids = await this.redis.zrevrange(PUR_USER_PREFIX + userId, 0, -1);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(...ids.map((id) => PUR_TX_PREFIX + id));
    return raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as PurchaseInfo);
  }

  /**
   * Purchases for one user + product, most-recent-first.
   *
   * Served from the `user_product` set that `savePurchase` already maintains for
   * `hasPurchased`, so this reads only the rows for this product rather than the
   * user's whole purchase history.
   *
   * That set is unordered — unlike the per-user sorted set — so the
   * most-recent-first contract is restored by an explicit sort here. The row
   * count is per-product, so this is small.
   */
  async getPurchasesForProduct(userId: string, productId: string): Promise<PurchaseInfo[]> {
    const ids = await this.redis.smembers(PUR_USER_PRODUCT_PREFIX + userId + ':' + productId);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(...ids.map((id) => PUR_TX_PREFIX + id));
    return raws
      .filter((r): r is string => r != null)
      .map((r) => JSON.parse(r) as PurchaseInfo)
      .sort((a, b) => Date.parse(b.purchasedAt) - Date.parse(a.purchasedAt));
  }

  async getPurchaseByTransactionId(txId: string): Promise<PurchaseInfo | null> {
    const raw = await this.redis.get(PUR_TX_PREFIX + txId);
    return raw ? (JSON.parse(raw) as PurchaseInfo) : null;
  }

  async hasPurchased(userId: string, productId: string): Promise<boolean> {
    const count = await this.redis.scard(PUR_USER_PRODUCT_PREFIX + userId + ':' + productId);
    return count > 0;
  }

  async reassignPurchase(transactionId: string, newUserId: string): Promise<boolean> {
    const txKey = PUR_TX_PREFIX + transactionId;
    const raw = await this.redis.get(txKey);
    if (!raw) return false;
    const existing = JSON.parse(raw) as PurchaseInfo;
    if (existing.userId === newUserId) return true;

    const updated: PurchaseInfo = { ...existing, userId: newUserId };
    const score = Date.parse(updated.purchasedAt) || Date.now();
    const oldUserProductKey = PUR_USER_PRODUCT_PREFIX + existing.userId + ':' + existing.productId;
    const newUserProductKey = PUR_USER_PRODUCT_PREFIX + newUserId + ':' + existing.productId;

    const pipeline = this.redis.multi();
    pipeline.set(txKey, JSON.stringify(updated));
    pipeline.zrem(PUR_USER_PREFIX + existing.userId, transactionId);
    pipeline.zadd(PUR_USER_PREFIX + newUserId, score, transactionId);
    pipeline.srem(oldUserProductKey, transactionId);
    pipeline.sadd(newUserProductKey, transactionId);
    await pipeline.exec();
    return true;
  }

  async deletePurchases(userId: string, productId: string): Promise<number> {
    const userProductKey = PUR_USER_PRODUCT_PREFIX + userId + ':' + productId;
    const ids = await this.redis.smembers(userProductKey);
    if (ids.length === 0) return 0;

    const pipeline = this.redis.multi();
    for (const id of ids) {
      pipeline.del(PUR_TX_PREFIX + id);
      pipeline.zrem(PUR_USER_PREFIX + userId, id);
      pipeline.srem(PUR_ALL, id);
    }
    pipeline.del(userProductKey);
    await pipeline.exec();
    return ids.length;
  }

  async deletePurchaseByTransactionId(transactionId: string): Promise<boolean> {
    const txKey = PUR_TX_PREFIX + transactionId;
    const raw = await this.redis.get(txKey);
    if (!raw) return false;
    const existing = JSON.parse(raw) as PurchaseInfo;

    const pipeline = this.redis.multi();
    pipeline.del(txKey);
    pipeline.zrem(PUR_USER_PREFIX + existing.userId, transactionId);
    pipeline.srem(PUR_USER_PRODUCT_PREFIX + existing.userId + ':' + existing.productId, transactionId);
    pipeline.srem(PUR_ALL, transactionId);
    await pipeline.exec();
    return true;
  }

  async listAll(): Promise<PurchaseInfo[]> {
    const ids = await this.redis.smembers(PUR_ALL);
    return mgetJsonAll<PurchaseInfo>(this.redis, PUR_TX_PREFIX, ids);
  }

  async aggregateNonConsumable(): Promise<NonConsumablePurchaseAggregate> {
    return accumulate(
      this.redis,
      PUR_TX_PREFIX,
      await this.redis.smembers(PUR_ALL),
      createNonConsumableAccumulator(),
    );
  }

  async aggregateStarted(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    return accumulate(
      this.redis,
      PUR_TX_PREFIX,
      await this.redis.smembers(PUR_ALL),
      createRangeAccumulator(rangeOptions(query, PURCHASES_STARTED)),
    );
  }
}

/**
 * Redis-backed cache adapter — share Apple API JWT / Google OAuth tokens across cluster nodes.
 *
 * Implements `CacheAdapter` so it plugs into the same default-cache slot used
 * by the Apple JWT minter and Google OAuth token minter.
 */
export class RedisCacheAdapter implements CacheAdapter {
  constructor(
    private readonly redis: IORedis,
    private readonly prefix = 'onesub:cache:',
  ) {}

  async get<T = unknown>(key: string): Promise<T | null> {
    const raw = await this.redis.get(this.prefix + key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const fullKey = this.prefix + key;
    const payload = JSON.stringify(value);
    if (ttlSeconds && ttlSeconds > 0) {
      await this.redis.set(fullKey, payload, 'EX', ttlSeconds);
    } else {
      await this.redis.set(fullKey, payload);
    }
  }

  async del(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }
}

const WEBHOOK_EVENT_PREFIX = 'onesub:webhook:event:';
const DEFAULT_WEBHOOK_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days — covers Apple's 3-day retry window

/**
 * Redis-backed webhook idempotency store.
 *
 * Uses `SET key '1' EX ttl NX` — a single atomic command that sets the key
 * only if it does not already exist. Returns 'OK' (new event) or null
 * (already seen), with no race between a GET and a subsequent SET.
 *
 * Prefer this over `CacheWebhookEventStore(new RedisCacheAdapter(...))` for
 * production deployments; the cache-based variant is non-atomic under
 * concurrent retries.
 */
export class RedisWebhookEventStore implements WebhookEventStore {
  constructor(
    private readonly redis: IORedis,
    private readonly ttlSeconds = DEFAULT_WEBHOOK_TTL_SECONDS,
  ) {}

  async markIfNew(provider: 'apple' | 'google', eventId: string): Promise<boolean> {
    const key = WEBHOOK_EVENT_PREFIX + provider + ':' + eventId;
    const result = await this.redis.set(key, '1', 'EX', this.ttlSeconds, 'NX');
    return result === 'OK';
  }

  async unmark(provider: 'apple' | 'google', eventId: string): Promise<void> {
    await this.redis.del(WEBHOOK_EVENT_PREFIX + provider + ':' + eventId);
  }
}
