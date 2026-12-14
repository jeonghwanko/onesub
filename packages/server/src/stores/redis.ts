import type { GoogleJob, GoogleOutbox } from '../services/acknowledgement.js';
import type { PurchaseWrite } from '../store.js';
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
import { purchaseConflict } from '../store.js';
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
 *   onesub:sub:owner:<originalTransactionId>   → userId (cheap prev-owner lookup in save(); written by the same script as the record)
 *   onesub:sub:asof:<originalTransactionId>    → the record's stateAsOf, compared atomically by save()
 *   onesub:sub:user:<userId>                   → SortedSet of originalTransactionIds, scored by updatedAt (ms)
 *   onesub:sub:all:sorted                      → SortedSet of originalTransactionIds, scored by save time (for listAll/listFiltered)
 *   onesub:purchase:tx:<transactionId>         → JSON PurchaseInfo
 *   onesub:purchase:user:<userId>              → SortedSet of transactionIds, scored by purchasedAt (ms)
 *   onesub:purchase:user_product:<u>:<p>       → Set of transactionIds (for non-consumable hasPurchased)
 *   onesub:purchase:nc:<u>:<p>                 → transactionId holding this user's non-consumable (SET NX claim)
 *   onesub:purchase:all                        → Set of transactionIds
 *   onesub:cache:<key>                         → string with TTL (RedisCacheAdapter)
 *   onesub:webhook:event:<provider>:<id>       → "1" with TTL (RedisWebhookEventStore)
 */


function redisKeys(prefix: string) {
  return {
    JOBS: prefix + 'onesub:google:jobs',
    SUB_TX_PREFIX: prefix + 'onesub:sub:tx:',
    SUB_OWNER_PREFIX: prefix + 'onesub:sub:owner:',
    SUB_USER_PREFIX: prefix + 'onesub:sub:user:',
    SUB_ALL_SORTED: prefix + 'onesub:sub:all:sorted',
    SUB_AS_OF_PREFIX: prefix + 'onesub:sub:asof:',
    PUR_TX_PREFIX: prefix + 'onesub:purchase:tx:',
    PUR_USER_PREFIX: prefix + 'onesub:purchase:user:',
    PUR_USER_PRODUCT_PREFIX: prefix + 'onesub:purchase:user_product:',
    PUR_NON_CONSUMABLE_PREFIX: prefix + 'onesub:purchase:nc:',
    PUR_ALL: prefix + 'onesub:purchase:all',
  };
}

function redisOutbox(redis: IORedis, jobs: string): GoogleOutbox {
  return {
    async lease() {
      const now = Date.now();
      const id = await redis.eval(`
        local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1)
        if #due == 0 then return nil end
        redis.call('ZADD', KEYS[1], ARGV[2], due[1])
        return due[1]
      `, 1, jobs, now, now + 120_000);
      if (typeof id === 'string') return { id, payload: JSON.parse(id) as GoogleJob };
      return undefined;
    },
    async complete(id) {
      await redis.zrem(jobs, id);
    },
  };
}

// Global sorted set (score = save timestamp ms) — enables ordered listAll and
// O(log n + limit) fast-path pagination when no secondary filters are applied.
// Snapshot time of the record (`stateAsOf`) as a plain string, so the save
// script can compare it without decoding JSON.

/**
 * Upsert a subscription unless the stored snapshot is newer (lifecycle.ts).
 * `stateAsOf` values are all `Date#toISOString()` output — fixed width, UTC — so
 * string order is time order.
 *
 * KEYS: tx record, as-of, owner, new user's set, global set.
 * ARGV: record JSON, stateAsOf ('' = none), userId, score, originalTransactionId,
 *       previous owner for records without an owner key ('' = none), user-set prefix.
 */
const SAVE_SUBSCRIPTION_SCRIPT = `
local asof = ARGV[2]
if asof ~= '' then
  local cur = redis.call('GET', KEYS[2])
  if cur and cur > asof then return 0 end
end
local prev = redis.call('GET', KEYS[3])
if not prev then
  if ARGV[6] ~= '' then
    prev = ARGV[6]
  else
    local legacy = redis.call('GET', KEYS[1])
    if legacy then return legacy end
  end
end
if ARGV[8] ~= '' then redis.call('ZADD', KEYS[6], ARGV[4], ARGV[8]) end
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SET', KEYS[3], ARGV[3])
if asof ~= '' then redis.call('SET', KEYS[2], asof) else redis.call('DEL', KEYS[2]) end
if prev and prev ~= ARGV[3] then redis.call('ZREM', ARGV[7] .. prev, ARGV[5]) end
redis.call('ZADD', KEYS[4], ARGV[4], ARGV[5])
redis.call('ZADD', KEYS[5], ARGV[4], ARGV[5])
return 1
`;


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
  readonly googleOutbox: GoogleOutbox;

  private readonly keys: ReturnType<typeof redisKeys>;

  constructor(private readonly redis: IORedis, prefix = '') {
    this.keys = redisKeys(prefix);
    this.googleOutbox = redisOutbox(redis, this.keys.JOBS);
  }

  async save(sub: SubscriptionInfo, job?: GoogleJob): Promise<void> {
    const score = Date.now();
    const txKey = this.keys.SUB_TX_PREFIX + sub.originalTransactionId;
    const ownerKey = this.keys.SUB_OWNER_PREFIX + sub.originalTransactionId;

    // The common path needs one round trip. For records predating the owner
    // key the script returns the old JSON without writing. Retrying checks
    // snapshot order and the current owner again before publishing any job.
    const save = (legacyPrevUserId: string) => this.redis.eval(
      SAVE_SUBSCRIPTION_SCRIPT,
      6,
      txKey,
      this.keys.SUB_AS_OF_PREFIX + sub.originalTransactionId,
      ownerKey,
      this.keys.SUB_USER_PREFIX + sub.userId,
      this.keys.SUB_ALL_SORTED,
      this.keys.JOBS,
      JSON.stringify(sub),
      sub.stateAsOf ?? '',
      sub.userId,
      String(score),
      sub.originalTransactionId,
      legacyPrevUserId,
      this.keys.SUB_USER_PREFIX,
      job ? JSON.stringify(job) : '',
    );
    const legacy = await save('');
    if (typeof legacy === 'string') {
      await save((JSON.parse(legacy) as SubscriptionInfo).userId);
    }
  }

  async getByUserId(userId: string): Promise<SubscriptionInfo | null> {
    const userKey = this.keys.SUB_USER_PREFIX + userId;
    // ZREVRANGE 0 0 = most-recent (highest score)
    const ids = await this.redis.zrevrange(userKey, 0, 0);
    if (ids.length === 0) return null;
    const raw = await this.redis.get(this.keys.SUB_TX_PREFIX + ids[0]);
    const sub = raw ? (JSON.parse(raw) as SubscriptionInfo) : null;
    return sub?.userId === userId ? sub : null;
  }

  async getAllByUserId(userId: string): Promise<SubscriptionInfo[]> {
    const userKey = this.keys.SUB_USER_PREFIX + userId;
    const ids = await this.redis.zrevrange(userKey, 0, -1);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(...ids.map((id) => this.keys.SUB_TX_PREFIX + id));
    return raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as SubscriptionInfo)
      .filter(row => row.userId === userId);
  }

  async getByTransactionId(txId: string): Promise<SubscriptionInfo | null> {
    const raw = await this.redis.get(this.keys.SUB_TX_PREFIX + txId);
    return raw ? (JSON.parse(raw) as SubscriptionInfo) : null;
  }

  async listAll(): Promise<SubscriptionInfo[]> {
    // ZREVRANGE on the sorted set gives newest-first order (vs random SMEMBERS).
    const ids = await this.redis.zrevrange(this.keys.SUB_ALL_SORTED, 0, -1);
    return mgetJsonAll<SubscriptionInfo>(this.redis, this.keys.SUB_TX_PREFIX, ids);
  }

  // Metrics aggregates. Redis has no GROUP BY to push into, so these still read
  // every record, but they snapshot the id list once and stream the records
  // through the shared accumulators in bounded chunks, instead of materializing
  // the whole table in one MGET reply and one array as listAll() does.

  private allSubscriptionIds(): Promise<string[]> {
    return this.redis.zrange(this.keys.SUB_ALL_SORTED, 0, -1);
  }

  async aggregateActive(now: Date): Promise<ActiveSubscriptionAggregate> {
    return accumulate(
      this.redis,
      this.keys.SUB_TX_PREFIX,
      await this.allSubscriptionIds(),
      createActiveSubscriptionAccumulator(now.getTime()),
    );
  }

  async aggregateStarted(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    return accumulate(
      this.redis,
      this.keys.SUB_TX_PREFIX,
      await this.allSubscriptionIds(),
      createRangeAccumulator(rangeOptions(query, SUBSCRIPTIONS_STARTED)),
    );
  }

  async aggregateExpired(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    return accumulate(
      this.redis,
      this.keys.SUB_TX_PREFIX,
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
        this.redis.zrevrange(this.keys.SUB_ALL_SORTED, offset, offset + limit - 1),
        this.redis.zcard(this.keys.SUB_ALL_SORTED),
      ]);
      if (ids.length === 0) return { items: [], total, limit, offset };
      const raws = await this.redis.mget(...ids.map((id) => this.keys.SUB_TX_PREFIX + id));
      const items = raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as SubscriptionInfo);
      return { items, total, limit, offset };
    }

    // Slow path: secondary filters require full scan. Results come in
    // newest-first order. For >100k rows pair with Postgres or Redis Stack.
    const allIds = await this.redis.zrevrange(this.keys.SUB_ALL_SORTED, 0, -1);
    if (allIds.length === 0) return { items: [], total: 0, limit, offset };
    const all = await mgetJsonAll<SubscriptionInfo>(this.redis, this.keys.SUB_TX_PREFIX, allIds);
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
  readonly googleOutbox: GoogleOutbox;

  private readonly keys: ReturnType<typeof redisKeys>;

  constructor(private readonly redis: IORedis, prefix = '') {
    this.keys = redisKeys(prefix);
    this.googleOutbox = redisOutbox(redis, this.keys.JOBS);
  }

  // Recheck this value inside the committing Lua script. Older rows may lack a claim.
  private async observedHolder(userId: string, productId: string, transactionId: string): Promise<string | null> {
    const holder = await this.redis.get(this.keys.PUR_NON_CONSUMABLE_PREFIX + userId + ':' + productId);
    if (holder === transactionId) return holder;
    const other = holder ? await this.getPurchaseByTransactionId(holder) : null;
    if ((other?.type === 'non_consumable' && other.userId === userId && other.productId === productId) ||
        await this.otherNonConsumable(userId, productId, transactionId)) {
      throw purchaseConflict('NON_CONSUMABLE_ALREADY_OWNED');
    }
    return holder;
  }

  private async otherNonConsumable(userId: string, productId: string, transactionId: string): Promise<string | null> {
    const ids = (await this.redis.smembers(this.keys.PUR_USER_PRODUCT_PREFIX + userId + ':' + productId)).filter(
      (id) => id !== transactionId,
    );
    if (ids.length === 0) return null;
    const raws = await this.redis.mget(...ids.map((id) => this.keys.PUR_TX_PREFIX + id));
    for (const raw of raws) {
      const p = raw ? (JSON.parse(raw) as PurchaseInfo) : null;
      if (p?.type === 'non_consumable' && p.userId === userId && p.productId === productId) return p.transactionId;
    }
    return null;
  }

  async savePurchase(purchase: PurchaseInfo, options?: PurchaseWrite): Promise<void> {
    const txKey = this.keys.PUR_TX_PREFIX + purchase.transactionId;

    const { transactionId, productId, userId } = purchase;
    const nc = purchase.type === 'non_consumable';
    const ncKey = this.keys.PUR_NON_CONSUMABLE_PREFIX + userId + ':' + productId;
    const holder = nc ? await this.observedHolder(userId, productId, transactionId) : null;

    // A single script publishes the transaction, ownership, indexes and job.
    // Return the original record on a duplicate. Never index caller-supplied
    // metadata for a transaction already owned by somebody else.
    const result = await this.redis.eval(`
      local current = redis.call('GET', KEYS[1])
      if current then return current end
      if ARGV[4] == '1' then
        local owner = redis.call('GET', KEYS[2]) or ''
        if owner ~= ARGV[5] then return 0 end
      end
      if ARGV[6] ~= '' then redis.call('ZADD', KEYS[6], ARGV[7], ARGV[6]) end
      redis.call('SET', KEYS[1], ARGV[1])
      if ARGV[4] == '1' then redis.call('SET', KEYS[2], ARGV[2]) end
      redis.call('ZADD', KEYS[3], ARGV[3], ARGV[2])
      redis.call('SADD', KEYS[4], ARGV[2])
      redis.call('SADD', KEYS[5], ARGV[2])
      return 1
    `, 6, txKey, ncKey, this.keys.PUR_USER_PREFIX + userId, this.keys.PUR_USER_PRODUCT_PREFIX + userId + ':' + productId,
    this.keys.PUR_ALL, this.keys.JOBS, JSON.stringify(purchase), transactionId, Date.parse(purchase.purchasedAt) || Date.now(),
    nc ? '1' : '0', holder ?? '', options?.job ? JSON.stringify(options.job) : '', Date.now());
    if (result === 1) return;
    if (typeof result !== 'string') throw purchaseConflict('NON_CONSUMABLE_ALREADY_OWNED');

    const existing = JSON.parse(result) as PurchaseInfo;
    if (existing.userId !== userId) throw purchaseConflict('TRANSACTION_BELONGS_TO_OTHER_USER');
    // Repair legacy indexes only if neither a refund nor a transfer won the race.
    const existingNc = existing.type === 'non_consumable';
    const claim = existingNc ? await this.observedHolder(userId, existing.productId, transactionId) : null;
    const repaired = await this.redis.eval(`
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
      if ARGV[4] == '1' then
        local owner = redis.call('GET', KEYS[2]) or ''
        if owner ~= ARGV[5] and owner ~= ARGV[2] then return -1 end
        redis.call('SET', KEYS[2], ARGV[2])
      end
      redis.call('ZADD', KEYS[3], ARGV[3], ARGV[2])
      redis.call('SADD', KEYS[4], ARGV[2])
      redis.call('SADD', KEYS[5], ARGV[2])
      return 1
    `, 5, txKey, this.keys.PUR_NON_CONSUMABLE_PREFIX + userId + ':' + existing.productId,
    this.keys.PUR_USER_PREFIX + userId, this.keys.PUR_USER_PRODUCT_PREFIX + userId + ':' + existing.productId, this.keys.PUR_ALL,
    result, transactionId, Date.parse(existing.purchasedAt) || Date.now(), existingNc ? '1' : '0', claim ?? '');
    if (repaired === -1) throw purchaseConflict('NON_CONSUMABLE_ALREADY_OWNED');
    if (repaired === 0) throw new Error('Purchase changed during restore, retry');
    options?.onDuplicate?.();
  }

  async getPurchasesByUserId(userId: string): Promise<PurchaseInfo[]> {
    const ids = await this.redis.zrevrange(this.keys.PUR_USER_PREFIX + userId, 0, -1);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(...ids.map((id) => this.keys.PUR_TX_PREFIX + id));
    return raws.filter((r): r is string => r != null).map((r) => JSON.parse(r) as PurchaseInfo)
      .filter(row => row.userId === userId);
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
    const ids = await this.redis.smembers(this.keys.PUR_USER_PRODUCT_PREFIX + userId + ':' + productId);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(...ids.map((id) => this.keys.PUR_TX_PREFIX + id));
    return raws
      .filter((r): r is string => r != null)
      .map((r) => JSON.parse(r) as PurchaseInfo)
      .filter(row => row.userId === userId && row.productId === productId)
      .sort((a, b) => Date.parse(b.purchasedAt) - Date.parse(a.purchasedAt));
  }

  async getPurchaseByTransactionId(txId: string): Promise<PurchaseInfo | null> {
    const raw = await this.redis.get(this.keys.PUR_TX_PREFIX + txId);
    return raw ? (JSON.parse(raw) as PurchaseInfo) : null;
  }

  async hasPurchased(userId: string, productId: string): Promise<boolean> {
    const id = await this.redis.srandmember(this.keys.PUR_USER_PRODUCT_PREFIX + userId + ':' + productId);
    if (!id) return false;
    const row = await this.getPurchaseByTransactionId(id);
    if (row?.userId === userId && row.productId === productId) return true;
    return (await this.getPurchasesForProduct(userId, productId)).length > 0;
  }

  async reassignPurchase(transactionId: string, newUserId: string): Promise<boolean> {
    const txKey = this.keys.PUR_TX_PREFIX + transactionId;
    const raw = await this.redis.get(txKey);
    if (!raw) return false;
    const existing = JSON.parse(raw) as PurchaseInfo;
    if (existing.userId === newUserId) return true;
    const nc = existing.type === 'non_consumable';
    const target = this.keys.PUR_NON_CONSUMABLE_PREFIX + newUserId + ':' + existing.productId;
    const holder = nc ? await this.observedHolder(newUserId, existing.productId, transactionId) : null;

    const updated: PurchaseInfo = { ...existing, userId: newUserId };
    const score = Date.parse(updated.purchasedAt) || Date.now();
    const oldUserProductKey = this.keys.PUR_USER_PRODUCT_PREFIX + existing.userId + ':' + existing.productId;
    const newUserProductKey = this.keys.PUR_USER_PRODUCT_PREFIX + newUserId + ':' + existing.productId;

    // Compare the observed row and destination claim before moving any indexes.
    // A refund between GET and EVAL must never recreate the deleted purchase.
    const moved = await this.redis.eval(`
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
      if ARGV[5] == '1' then
        if (redis.call('GET', KEYS[7]) or '') ~= ARGV[6] then return -1 end
        if redis.call('GET', KEYS[6]) == ARGV[3] then redis.call('DEL', KEYS[6]) end
        redis.call('SET', KEYS[7], ARGV[3])
      end
      redis.call('SET', KEYS[1], ARGV[2])
      redis.call('ZREM', KEYS[2], ARGV[3])
      redis.call('ZADD', KEYS[3], ARGV[4], ARGV[3])
      redis.call('SREM', KEYS[4], ARGV[3])
      redis.call('SADD', KEYS[5], ARGV[3])
      return 1
    `, 7, txKey, this.keys.PUR_USER_PREFIX + existing.userId, this.keys.PUR_USER_PREFIX + newUserId,
    oldUserProductKey, newUserProductKey, this.keys.PUR_NON_CONSUMABLE_PREFIX + existing.userId + ':' + existing.productId,
    target, raw, JSON.stringify(updated), transactionId, score, nc ? '1' : '0', holder ?? '');
    if (moved === -1) throw purchaseConflict('NON_CONSUMABLE_ALREADY_OWNED');
    if (moved === 0) return (await this.getPurchaseByTransactionId(transactionId))?.userId === newUserId;
    return true;
  }

  async deletePurchases(userId: string, productId: string): Promise<number> {
    const ids = await this.redis.smembers(this.keys.PUR_USER_PRODUCT_PREFIX + userId + ':' + productId);
    let deleted = 0;
    // A stale secondary index must never authorize deleting another owner's row.
    for (let i = 0; i < ids.length; i += 64) {
      const results = await Promise.all(ids.slice(i, i + 64).map(id =>
        this.deleteCurrent(id, { userId, productId })));
      deleted += results.filter(Boolean).length;
    }
    return deleted;
  }

  async deletePurchaseByTransactionId(transactionId: string): Promise<boolean> {
    return this.deleteCurrent(transactionId);
  }

  private async deleteCurrent(transactionId: string, scope?: { userId: string; productId: string }): Promise<boolean> {
    const txKey = this.keys.PUR_TX_PREFIX + transactionId;
    const raw = await this.redis.get(txKey);
    if (!raw) return false;
    const existing = JSON.parse(raw) as PurchaseInfo;
    if (scope && (existing.userId !== scope.userId || existing.productId !== scope.productId)) return false;
    const removed = await this.redis.eval(`
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
      if redis.call('GET', KEYS[5]) == ARGV[2] then redis.call('DEL', KEYS[5]) end
      redis.call('DEL', KEYS[1])
      redis.call('ZREM', KEYS[2], ARGV[2])
      redis.call('SREM', KEYS[3], ARGV[2])
      redis.call('SREM', KEYS[4], ARGV[2])
      return 1
    `, 5, txKey, this.keys.PUR_USER_PREFIX + existing.userId,
    this.keys.PUR_USER_PRODUCT_PREFIX + existing.userId + ':' + existing.productId, this.keys.PUR_ALL,
    this.keys.PUR_NON_CONSUMABLE_PREFIX + existing.userId + ':' + existing.productId, raw, transactionId);
    if (removed === 0 && await this.redis.get(txKey)) throw new Error('Purchase changed during refund, retry');
    return removed === 1;
  }

  async listAll(): Promise<PurchaseInfo[]> {
    const ids = await this.redis.smembers(this.keys.PUR_ALL);
    return mgetJsonAll<PurchaseInfo>(this.redis, this.keys.PUR_TX_PREFIX, ids);
  }

  async aggregateNonConsumable(): Promise<NonConsumablePurchaseAggregate> {
    return accumulate(
      this.redis,
      this.keys.PUR_TX_PREFIX,
      await this.redis.smembers(this.keys.PUR_ALL),
      createNonConsumableAccumulator(),
    );
  }

  async aggregateStarted(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    return accumulate(
      this.redis,
      this.keys.PUR_TX_PREFIX,
      await this.redis.smembers(this.keys.PUR_ALL),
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
    private readonly prefix = '',
  ) {}

  async markIfNew(provider: 'apple' | 'google', eventId: string): Promise<boolean> {
    const key = this.prefix + WEBHOOK_EVENT_PREFIX + provider + ':' + eventId;
    const result = await this.redis.set(key, '1', 'EX', this.ttlSeconds, 'NX');
    return result === 'OK';
  }

  async unmark(provider: 'apple' | 'google', eventId: string): Promise<void> {
    await this.redis.del(this.prefix + WEBHOOK_EVENT_PREFIX + provider + ':' + eventId);
  }
}
