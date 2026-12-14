import { vi, describe, expect, it, beforeAll, beforeEach } from 'vitest';
import IORedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import {
  RedisSubscriptionStore,
  RedisPurchaseStore,
  RedisCacheAdapter,
  RedisWebhookEventStore,
  REDIS_MGET_CHUNK_SIZE,
} from '../stores/redis.js';
import {
  aggregateActiveSubscriptions,
  aggregateNonConsumablePurchases,
  aggregateRange,
  PURCHASES_STARTED,
  rangeOptions,
  SUBSCRIPTIONS_EXPIRED,
  SUBSCRIPTIONS_STARTED,
} from '../metrics-aggregate.js';
import { SUBSCRIPTION_STATUS } from '@onesub/shared';
import type { SubscriptionInfo, PurchaseInfo } from '@onesub/shared';

let sharedRedis: Redis | undefined;

async function makeRedis(): Promise<Redis> {
  // ioredis-mock's surface matches ioredis enough for our store's methods
  // (set/get/zadd/zrevrange/sadd/smembers/multi). Cast to keep TS happy.
  //
  // The mock keeps a process-wide store across instances, so a fresh instance
  // buys no isolation — flushing is what gives each test a clean slate. One
  // instance is reused because each `new IORedisMock()` registers a listener on
  // a shared emitter, and this file makes enough of them to trip
  // MaxListenersExceededWarning — noise that would mask a real leak later.
  sharedRedis ??= new IORedisMock() as unknown as Redis;
  await sharedRedis.flushall();
  return sharedRedis;
}

const baseSub: SubscriptionInfo = {
  originalTransactionId: 'tx-1',
  userId: 'alice',
  productId: 'pro_monthly',
  platform: 'apple',
  status: SUBSCRIPTION_STATUS.ACTIVE,
  expiresAt: '2030-01-01T00:00:00.000Z',
  purchasedAt: '2025-01-01T00:00:00.000Z',
  willRenew: true,
};

describe('RedisSubscriptionStore', () => {
  let redis: Redis;
  let store: RedisSubscriptionStore;

  beforeEach(async () => {
    redis = await makeRedis();
    store = new RedisSubscriptionStore(redis);
  });

  it('save + getByTransactionId round-trip', async () => {
    await store.save(baseSub);
    const fetched = await store.getByTransactionId('tx-1');
    expect(fetched).toEqual(baseSub);
  });

  it('getByUserId returns the most-recent record', async () => {
    await store.save({ ...baseSub, originalTransactionId: 'tx-1', expiresAt: '2026-01-01T00:00:00.000Z' });
    // Force a 1ms gap so the second save lands with a higher zadd score.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({ ...baseSub, originalTransactionId: 'tx-2', expiresAt: '2027-01-01T00:00:00.000Z' });
    const latest = await store.getByUserId('alice');
    expect(latest?.originalTransactionId).toBe('tx-2');
  });

  it('getAllByUserId returns every tx newest-first', async () => {
    await store.save({ ...baseSub, originalTransactionId: 'tx-1' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({ ...baseSub, originalTransactionId: 'tx-2' });
    const all = await store.getAllByUserId('alice');
    expect(all.map((s) => s.originalTransactionId)).toEqual(['tx-2', 'tx-1']);
  });

  it('listAll surfaces subs across users', async () => {
    await store.save({ ...baseSub, originalTransactionId: 'tx-a', userId: 'alice' });
    await store.save({ ...baseSub, originalTransactionId: 'tx-b', userId: 'bob' });
    const all = await store.listAll();
    expect(all).toHaveLength(2);
  });

  it('listFiltered respects userId + status filters', async () => {
    await store.save({ ...baseSub, originalTransactionId: 'tx-a', userId: 'alice' });
    await store.save({ ...baseSub, originalTransactionId: 'tx-b', userId: 'alice', status: SUBSCRIPTION_STATUS.EXPIRED });
    const result = await store.listFiltered({ userId: 'alice', status: SUBSCRIPTION_STATUS.ACTIVE });
    expect(result.total).toBe(1);
    expect(result.items[0].originalTransactionId).toBe('tx-a');
  });

  it('listFiltered pure pagination fast path returns correct total + page', async () => {
    for (let i = 0; i < 5; i++) {
      await store.save({ ...baseSub, originalTransactionId: `tx-p${i}`, userId: `user${i}` });
    }
    const page1 = await store.listFiltered({ limit: 2, offset: 0 });
    expect(page1.total).toBe(5);
    expect(page1.items).toHaveLength(2);

    const page2 = await store.listFiltered({ limit: 2, offset: 2 });
    expect(page2.total).toBe(5);
    expect(page2.items).toHaveLength(2);

    // pages should not overlap
    const ids1 = page1.items.map((s) => s.originalTransactionId);
    const ids2 = page2.items.map((s) => s.originalTransactionId);
    expect(ids1.filter((id) => ids2.includes(id))).toHaveLength(0);
  });

  it('listAll returns items newest-first', async () => {
    await store.save({ ...baseSub, originalTransactionId: 'tx-old' });
    await new Promise((r) => setTimeout(r, 5));
    await store.save({ ...baseSub, originalTransactionId: 'tx-new' });
    const all = await store.listAll();
    expect(all[0].originalTransactionId).toBe('tx-new');
    expect(all[1].originalTransactionId).toBe('tx-old');
  });

  it('re-saving a transaction under a new userId removes it from the old user index', async () => {
    await store.save({ ...baseSub, originalTransactionId: 'tx-shared', userId: 'alice' });
    await store.save({ ...baseSub, originalTransactionId: 'tx-shared', userId: 'bob' });

    // alice must no longer resolve the subscription — otherwise one paid
    // subscription would stay live on both accounts forever.
    expect(await store.getByUserId('alice')).toBeNull();
    expect(await store.getAllByUserId('alice')).toEqual([]);

    const bobSub = await store.getByUserId('bob');
    expect(bobSub?.originalTransactionId).toBe('tx-shared');
    expect(bobSub?.userId).toBe('bob');

    // Still exactly one record globally.
    expect(await store.listAll()).toHaveLength(1);
  });

  it('uses one script without an owner preflight on a normal save', async () => {
    const check = vi.spyOn(redis, 'exists');
    const script = vi.spyOn(redis, 'eval');
    try {
      await store.save(baseSub);
      await store.save({ ...baseSub, userId: 'bob' });
      expect(check).not.toHaveBeenCalled();
      expect(script).toHaveBeenCalledTimes(2);
      expect(await store.getAllByUserId(baseSub.userId)).toEqual([]);
    } finally {
      check.mockRestore();
      script.mockRestore();
    }
  });

  it('rebind still works for records written before the owner side-key existed', async () => {
    // Simulate a legacy record: full tx key + indexes, no onesub:sub:owner:* key.
    const legacy = { ...baseSub, originalTransactionId: 'tx-legacy' };
    await redis.set('onesub:sub:tx:tx-legacy', JSON.stringify(legacy));
    await redis.zadd('onesub:sub:user:alice', Date.now(), 'tx-legacy');
    await redis.zadd('onesub:sub:all:sorted', Date.now(), 'tx-legacy');

    // save() must fall back to the full record to detect the rebind, then
    // backfill the side-key.
    await store.save({ ...legacy, userId: 'bob' });
    expect(await store.getAllByUserId('alice')).toEqual([]);
    expect((await store.getByUserId('bob'))?.originalTransactionId).toBe('tx-legacy');
    expect(await redis.get('onesub:sub:owner:tx-legacy')).toBe('bob');
  });
});

const basePurchase: PurchaseInfo = {
  transactionId: 'p-1',
  userId: 'alice',
  productId: 'remove_ads',
  platform: 'apple',
  type: 'non_consumable',
  quantity: 1,
  purchasedAt: '2025-01-01T00:00:00.000Z',
};

describe('RedisPurchaseStore', () => {
  let redis: Redis;
  let store: RedisPurchaseStore;

  beforeEach(async () => {
    redis = await makeRedis();
    store = new RedisPurchaseStore(redis);
  });

  it('savePurchase + getPurchaseByTransactionId round-trip', async () => {
    await store.savePurchase(basePurchase);
    const fetched = await store.getPurchaseByTransactionId('p-1');
    expect(fetched).toEqual(basePurchase);
  });

  it('ignores a previous owner’s stale indexes after a transfer', async () => {
    await store.savePurchase(basePurchase);
    await store.reassignPurchase('p-1', 'bob');
    await redis.zadd('onesub:purchase:user:alice', 1, 'p-1');
    await redis.sadd('onesub:purchase:user_product:alice:remove_ads', 'p-1');
    expect(await store.getPurchasesByUserId('alice')).toEqual([]);
    expect(await store.getPurchasesForProduct('alice', 'remove_ads')).toEqual([]);
    expect(await store.hasPurchased('alice', 'remove_ads')).toBe(false);
    expect(await store.deletePurchases('alice', 'remove_ads')).toBe(0);
    expect(await store.hasPurchased('bob', 'remove_ads')).toBe(true);
  });

  it('never resurrects a purchase deleted between transfer lookup and commit', async () => {
    await store.savePurchase(basePurchase);
    const key = 'onesub:purchase:tx:p-1';
    const snapshot = await redis.get(key);
    await store.deletePurchaseByTransactionId('p-1');
    const read = vi.spyOn(redis, 'get').mockResolvedValueOnce(snapshot);
    try {
      expect(await store.reassignPurchase('p-1', 'bob')).toBe(false);
      expect(await store.getPurchaseByTransactionId('p-1')).toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  it('refuses cross-user reuse of the same transactionId', async () => {
    await store.savePurchase(basePurchase);
    await expect(store.savePurchase({ ...basePurchase, userId: 'mallory' })).rejects.toThrow(
      /TRANSACTION_BELONGS_TO_OTHER_USER/,
    );
    // Loser's indexes must stay clean — the tx belongs to alice only.
    expect(await store.getPurchasesByUserId('mallory')).toEqual([]);
    expect(await store.hasPurchased('mallory', 'remove_ads')).toBe(false);
  });

  it('savePurchase is idempotent for the same user + transactionId', async () => {
    await store.savePurchase(basePurchase);
    await store.savePurchase(basePurchase);
    expect(await store.getPurchasesByUserId('alice')).toHaveLength(1);
    expect(await store.getPurchaseByTransactionId('p-1')).toEqual(basePurchase);
  });

  it('same-user retry backfills indexes after a crash between claim and index writes', async () => {
    // Simulate a crash after the SET NX claim but before the index pipeline:
    // the tx key exists, the indexes do not.
    await redis.set('onesub:purchase:tx:p-1', JSON.stringify(basePurchase));
    expect(await store.hasPurchased('alice', 'remove_ads')).toBe(false);

    // The client retry must repair the indexes, not early-return.
    await store.savePurchase(basePurchase);
    expect(await store.hasPurchased('alice', 'remove_ads')).toBe(true);
    expect(await store.getPurchasesByUserId('alice')).toHaveLength(1);
  });

  it('hasPurchased detects a non-consumable buy', async () => {
    await store.savePurchase(basePurchase);
    expect(await store.hasPurchased('alice', 'remove_ads')).toBe(true);
    expect(await store.hasPurchased('alice', 'other_product')).toBe(false);
  });

  it('getPurchasesForProduct reads only the requested product', async () => {
    await store.savePurchase(basePurchase);
    await store.savePurchase({ ...basePurchase, transactionId: 'p-2', productId: 'coins_100', type: 'consumable' });
    await store.savePurchase({ ...basePurchase, transactionId: 'p-3', productId: 'coins_100', type: 'consumable' });
    // Another user holding the same product must not leak in.
    await store.savePurchase({ ...basePurchase, transactionId: 'p-4', userId: 'bob', productId: 'coins_100', type: 'consumable' });

    const rows = await store.getPurchasesForProduct('alice', 'coins_100');
    expect(rows).toHaveLength(2);
    expect(rows.every((p) => p.userId === 'alice' && p.productId === 'coins_100')).toBe(true);
    expect(await store.getPurchasesForProduct('alice', 'nothing')).toEqual([]);
    expect(await store.getPurchasesForProduct('nobody', 'coins_100')).toEqual([]);
  });

  it('getPurchasesForProduct returns most-recent-first', async () => {
    // The user_product index is an unordered SET, unlike the per-user sorted
    // set, so the ordering contract depends on an explicit sort.
    await store.savePurchase({ ...basePurchase, transactionId: 'mid', productId: 'coins_100', type: 'consumable', purchasedAt: '2026-04-10T00:00:00.000Z' });
    await store.savePurchase({ ...basePurchase, transactionId: 'newest', productId: 'coins_100', type: 'consumable', purchasedAt: '2026-08-01T00:00:00.000Z' });
    await store.savePurchase({ ...basePurchase, transactionId: 'oldest', productId: 'coins_100', type: 'consumable', purchasedAt: '2026-01-01T00:00:00.000Z' });

    const rows = await store.getPurchasesForProduct('alice', 'coins_100');
    expect(rows.map((p) => p.transactionId)).toEqual(['newest', 'mid', 'oldest']);
  });

  it('getPurchasesForProduct reflects deletions and reassignment', async () => {
    await store.savePurchase({ ...basePurchase, transactionId: 'p-1', productId: 'coins_100', type: 'consumable' });
    await store.savePurchase({ ...basePurchase, transactionId: 'p-2', productId: 'coins_100', type: 'consumable' });

    await store.deletePurchaseByTransactionId('p-1');
    expect(await store.getPurchasesForProduct('alice', 'coins_100')).toHaveLength(1);

    await store.reassignPurchase('p-2', 'bob');
    expect(await store.getPurchasesForProduct('alice', 'coins_100')).toEqual([]);
    expect(await store.getPurchasesForProduct('bob', 'coins_100')).toHaveLength(1);
  });

  it('reassignPurchase moves ownership without losing the row', async () => {
    await store.savePurchase(basePurchase);
    expect(await store.reassignPurchase('p-1', 'bob')).toBe(true);
    const fetched = await store.getPurchaseByTransactionId('p-1');
    expect(fetched?.userId).toBe('bob');
    expect(await store.hasPurchased('alice', 'remove_ads')).toBe(false);
    expect(await store.hasPurchased('bob', 'remove_ads')).toBe(true);
  });

  it('deletePurchaseByTransactionId removes everywhere', async () => {
    await store.savePurchase(basePurchase);
    expect(await store.deletePurchaseByTransactionId('p-1')).toBe(true);
    expect(await store.getPurchaseByTransactionId('p-1')).toBeNull();
    expect(await store.hasPurchased('alice', 'remove_ads')).toBe(false);
  });
});

describe('RedisCacheAdapter', () => {
  it('round-trips with TTL', async () => {
    const cache = new RedisCacheAdapter(await makeRedis());
    await cache.set('k', { token: 'abc' }, 60);
    expect(await cache.get('k')).toEqual({ token: 'abc' });
  });

  it('returns null for missing keys', async () => {
    const cache = new RedisCacheAdapter(await makeRedis());
    expect(await cache.get('absent')).toBeNull();
  });
});

describe('RedisWebhookEventStore', () => {
  it('returns true on first sighting', async () => {
    const store = new RedisWebhookEventStore(await makeRedis());
    expect(await store.markIfNew('apple', 'uuid-1')).toBe(true);
  });

  it('returns false on duplicate (atomic SET NX)', async () => {
    const store = new RedisWebhookEventStore(await makeRedis());
    expect(await store.markIfNew('apple', 'uuid-1')).toBe(true);
    expect(await store.markIfNew('apple', 'uuid-1')).toBe(false);
  });

  it('namespaces apple vs google so the same id does not collide', async () => {
    const store = new RedisWebhookEventStore(await makeRedis());
    expect(await store.markIfNew('apple', 'shared-id')).toBe(true);
    expect(await store.markIfNew('google', 'shared-id')).toBe(true);
  });

  it('different event ids are independent', async () => {
    const store = new RedisWebhookEventStore(await makeRedis());
    expect(await store.markIfNew('google', 'msg-1')).toBe(true);
    expect(await store.markIfNew('google', 'msg-2')).toBe(true);
    expect(await store.markIfNew('google', 'msg-1')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Metrics aggregates
//
// The Redis aggregates stream records through the same accumulators that back
// the array reducers, in bounded MGET chunks. They must give exactly the answer
// the reducers give over listAll(), and must never issue an MGET larger than
// one chunk — which is the point of having them.
// ─────────────────────────────────────────────────────────────────────────────

describe('Redis metrics aggregates', () => {
  const NOW = new Date('2026-06-15T00:00:00.000Z');
  const RECORDS = REDIS_MGET_CHUNK_SIZE + 37; // spans two chunks, the second one partial
  const statuses = [
    SUBSCRIPTION_STATUS.ACTIVE,
    SUBSCRIPTION_STATUS.GRACE_PERIOD,
    SUBSCRIPTION_STATUS.EXPIRED,
    SUBSCRIPTION_STATUS.CANCELED,
  ] as const;

  function day(offset: number): string {
    return new Date(Date.UTC(2026, 3, 1) + offset * 86_400_000).toISOString();
  }

  let redis: Redis;
  let subs: RedisSubscriptionStore;
  let purchases: RedisPurchaseStore;
  let restoreMget: (() => void) | undefined;

  // Seeded once: the tests below only read. Seeding per test made this block
  // slow enough to time out under the full parallel suite.
  beforeAll(async () => {
    redis = await makeRedis();
    subs = new RedisSubscriptionStore(redis);
    purchases = new RedisPurchaseStore(redis);
    for (let i = 0; i < RECORDS; i++) {
      await subs.save({
        ...baseSub,
        originalTransactionId: `tx-${i}`,
        userId: `user-${i % 97}`,
        productId: i % 3 === 0 ? 'pro_yearly' : 'pro_monthly',
        platform: i % 2 === 0 ? 'apple' : 'google',
        status: statuses[i % statuses.length]!,
        purchasedAt: day(i % 60),
        expiresAt: day((i % 120) + 30),
      });
      // One buyer per purchase: a user may own a given non-consumable only once.
      await purchases.savePurchase({
        userId: `buyer-${i}`,
        productId: i % 4 === 0 ? 'coins_100' : 'lifetime',
        platform: i % 2 === 0 ? 'apple' : 'google',
        type: i % 4 === 0 ? 'consumable' : 'non_consumable',
        transactionId: `ptx-${i}`,
        purchasedAt: day(i % 45),
        quantity: 1,
      });
    }
  }, 60_000);

  function trackMgetSizes(): number[] {
    const sizes: number[] = [];
    const target = redis as unknown as { mget: (...keys: string[]) => Promise<(string | null)[]> };
    const original = target.mget;
    target.mget = (...keys: string[]) => {
      sizes.push(keys.length);
      return original.apply(redis, keys);
    };
    // The redis instance is shared across this file, so undo the wrapper.
    restoreMget = () => {
      target.mget = original;
    };
    return sizes;
  }

  it('aggregateActive equals the reducer over listAll', async () => {
    const expected = aggregateActiveSubscriptions(await subs.listAll(), NOW.getTime());
    expect(await subs.aggregateActive(NOW)).toEqual(expected);
    expect(expected.active).toBeGreaterThan(0);
  });

  it('aggregateStarted / aggregateExpired equal the reducer, with daily buckets', async () => {
    const query = { from: new Date(day(10)), to: new Date(day(70)), groupBy: 'day' as const };
    const all = await subs.listAll();

    const started = await subs.aggregateStarted(query);
    expect(started).toEqual(aggregateRange(all, rangeOptions(query, SUBSCRIPTIONS_STARTED)));
    expect(started.total).toBeGreaterThan(0);

    const expired = await subs.aggregateExpired(query);
    expect(expired).toEqual(aggregateRange(all, rangeOptions(query, SUBSCRIPTIONS_EXPIRED)));
    expect(expired.total).toBeGreaterThan(0);
  });

  it('purchase aggregates equal the reducer and exclude consumables', async () => {
    const all = await purchases.listAll();
    const nonConsumable = await purchases.aggregateNonConsumable();
    expect(nonConsumable).toEqual(aggregateNonConsumablePurchases(all));
    expect(nonConsumable.byProduct).not.toHaveProperty('coins_100');

    const query = { from: new Date(day(0)), to: new Date(day(20)), groupBy: 'none' as const };
    expect(await purchases.aggregateStarted(query)).toEqual(
      aggregateRange(all, rangeOptions(query, PURCHASES_STARTED)),
    );
  });

  it('never issues an MGET larger than one chunk', async () => {
    const sizes = trackMgetSizes();
    const query = { from: new Date(day(0)), to: new Date(day(90)), groupBy: 'none' as const };

    await subs.aggregateActive(NOW);
    await subs.aggregateStarted(query);
    await subs.aggregateExpired(query);
    await purchases.aggregateNonConsumable();
    await purchases.aggregateStarted(query);
    const listed = await subs.listAll();

    restoreMget?.();

    expect(listed).toHaveLength(RECORDS);
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(REDIS_MGET_CHUNK_SIZE);
  });

  it('listAll keeps the sorted-set order across chunk boundaries', async () => {
    // Saves in a tight loop can share a millisecond score, so compare against the
    // index itself rather than against insertion order.
    const indexOrder = await redis.zrevrange('onesub:sub:all:sorted', 0, -1);
    const listed = await subs.listAll();
    expect(listed.map((s) => s.originalTransactionId)).toEqual(indexOrder);
  });

});

describe('Redis metrics aggregates — empty store', () => {
  it('aggregates over an empty store are zero', async () => {
    const redis = await makeRedis();
    const subs = new RedisSubscriptionStore(redis);
    const purchases = new RedisPurchaseStore(redis);
    const NOW = new Date('2026-06-15T00:00:00.000Z');
    expect(await subs.aggregateActive(NOW)).toEqual({ active: 0, gracePeriod: 0, byProduct: {}, byPlatform: {} });
    expect(await purchases.aggregateNonConsumable()).toEqual({ total: 0, byProduct: {}, byPlatform: {} });
  });
});
