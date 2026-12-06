import { describe, it, expect, beforeEach } from 'vitest';
import { InMemorySubscriptionStore, InMemoryPurchaseStore } from '../store.js';
import {
  aggregateActiveSubscriptions,
  aggregateNonConsumablePurchases,
  aggregateRange,
  PURCHASES_STARTED,
  rangeOptions,
  SUBSCRIPTIONS_EXPIRED,
  SUBSCRIPTIONS_STARTED,
} from '../metrics-aggregate.js';
import type { SubscriptionInfo, PurchaseInfo } from '@onesub/shared';

const makeSub = (overrides?: Partial<SubscriptionInfo>): SubscriptionInfo => ({
  userId: 'user_123',
  productId: 'com.example.pro_monthly',
  platform: 'apple',
  status: 'active',
  expiresAt: '2025-12-31T00:00:00.000Z',
  originalTransactionId: 'txn_abc123',
  purchasedAt: '2025-01-01T00:00:00.000Z',
  willRenew: true,
  ...overrides,
});

describe('InMemorySubscriptionStore', () => {
  let store: InMemorySubscriptionStore;

  beforeEach(() => {
    store = new InMemorySubscriptionStore();
  });

  it('save() and getByUserId() returns the correct subscription', async () => {
    const sub = makeSub();
    await store.save(sub);

    const result = await store.getByUserId('user_123');
    expect(result).toEqual(sub);
  });

  it('save() and getByTransactionId() returns the correct subscription', async () => {
    const sub = makeSub();
    await store.save(sub);

    const result = await store.getByTransactionId('txn_abc123');
    expect(result).toEqual(sub);
  });

  it('getByUserId() returns null for an unknown user', async () => {
    const result = await store.getByUserId('nonexistent_user');
    expect(result).toBeNull();
  });

  it('getByTransactionId() returns null for an unknown transaction', async () => {
    const result = await store.getByTransactionId('nonexistent_txn');
    expect(result).toBeNull();
  });

  it('save() overwrites an existing subscription for the same userId', async () => {
    const original = makeSub({ status: 'active', expiresAt: '2025-06-01T00:00:00.000Z' });
    await store.save(original);

    const updated = makeSub({
      status: 'expired',
      expiresAt: '2025-01-15T00:00:00.000Z',
      originalTransactionId: 'txn_abc123',
    });
    await store.save(updated);

    const result = await store.getByUserId('user_123');
    expect(result?.status).toBe('expired');
    expect(result?.expiresAt).toBe('2025-01-15T00:00:00.000Z');
  });

  it('save() overwrites an existing subscription indexed by the same transactionId', async () => {
    const original = makeSub({ willRenew: true });
    await store.save(original);

    const updated = makeSub({ willRenew: false, originalTransactionId: 'txn_abc123' });
    await store.save(updated);

    const result = await store.getByTransactionId('txn_abc123');
    expect(result?.willRenew).toBe(false);
  });

  it('save() rebinding a transaction to a new userId removes it from the old user', async () => {
    const original = makeSub({ userId: 'user_A', originalTransactionId: 'txn_shared' });
    await store.save(original);

    const rebound = makeSub({ userId: 'user_B', originalTransactionId: 'txn_shared' });
    await store.save(rebound);

    // The old owner must not keep a stale copy — webhooks update by
    // transactionId, so a leftover record would stay 'active' forever.
    expect(await store.getByUserId('user_A')).toBeNull();
    expect(await store.getAllByUserId('user_A')).toEqual([]);

    expect(await store.getByUserId('user_B')).toEqual(rebound);
    expect(await store.getByTransactionId('txn_shared')).toEqual(rebound);

    // listAll and listFiltered agree there is exactly one record.
    expect(await store.listAll()).toHaveLength(1);
    const filtered = await store.listFiltered({});
    expect(filtered.total).toBe(1);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0].userId).toBe('user_B');
  });

  it('stores multiple subscriptions independently', async () => {
    const sub1 = makeSub({ userId: 'user_1', originalTransactionId: 'txn_1' });
    const sub2 = makeSub({ userId: 'user_2', originalTransactionId: 'txn_2', platform: 'google' });
    await store.save(sub1);
    await store.save(sub2);

    expect(await store.getByUserId('user_1')).toEqual(sub1);
    expect(await store.getByUserId('user_2')).toEqual(sub2);
    expect(await store.getByTransactionId('txn_1')).toEqual(sub1);
    expect(await store.getByTransactionId('txn_2')).toEqual(sub2);
  });
});

// ── InMemoryPurchaseStore ────────────────────────────────────────────────────

const makePurchase = (overrides?: Partial<PurchaseInfo>): PurchaseInfo => ({
  userId: 'user_1',
  productId: 'credits_10',
  platform: 'apple',
  type: 'consumable',
  transactionId: 'txn_p1',
  purchasedAt: '2026-01-01T00:00:00.000Z',
  quantity: 1,
  ...overrides,
});

describe('InMemoryPurchaseStore', () => {
  let purchaseStore: InMemoryPurchaseStore;

  beforeEach(() => {
    purchaseStore = new InMemoryPurchaseStore();
  });

  it('savePurchase + getPurchasesByUserId returns purchases', async () => {
    const p = makePurchase();
    await purchaseStore.savePurchase(p);

    const results = await purchaseStore.getPurchasesByUserId('user_1');
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual(p);
  });

  it('getPurchaseByTransactionId returns the correct purchase', async () => {
    const p = makePurchase();
    await purchaseStore.savePurchase(p);

    expect(await purchaseStore.getPurchaseByTransactionId('txn_p1')).toEqual(p);
    expect(await purchaseStore.getPurchaseByTransactionId('unknown')).toBeNull();
  });

  it('hasPurchased returns true for existing purchase', async () => {
    await purchaseStore.savePurchase(makePurchase({ type: 'non_consumable', productId: 'premium_unlock' }));

    expect(await purchaseStore.hasPurchased('user_1', 'premium_unlock')).toBe(true);
    expect(await purchaseStore.hasPurchased('user_1', 'other_product')).toBe(false);
    expect(await purchaseStore.hasPurchased('user_2', 'premium_unlock')).toBe(false);
  });

  it('stores multiple consumable purchases for same user+product', async () => {
    await purchaseStore.savePurchase(makePurchase({ transactionId: 'txn_1' }));
    await purchaseStore.savePurchase(makePurchase({ transactionId: 'txn_2' }));
    await purchaseStore.savePurchase(makePurchase({ transactionId: 'txn_3' }));

    const results = await purchaseStore.getPurchasesByUserId('user_1');
    expect(results).toHaveLength(3);
  });

  it('getPurchasesByUserId returns empty for unknown user', async () => {
    expect(await purchaseStore.getPurchasesByUserId('unknown')).toEqual([]);
  });

  it('stores purchases for different users independently', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1' }));
    await purchaseStore.savePurchase(makePurchase({ userId: 'b', transactionId: 't2' }));

    expect(await purchaseStore.getPurchasesByUserId('a')).toHaveLength(1);
    expect(await purchaseStore.getPurchasesByUserId('b')).toHaveLength(1);
  });

  it('savePurchase is idempotent for same transactionId + same userId', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1' }));
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1' }));
    expect(await purchaseStore.getPurchasesByUserId('a')).toHaveLength(1);
  });

  it('savePurchase rejects same transactionId from a different userId', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1' }));
    await expect(
      purchaseStore.savePurchase(makePurchase({ userId: 'b', transactionId: 't1' })),
    ).rejects.toMatchObject({ code: 'TRANSACTION_BELONGS_TO_OTHER_USER' });
    // Original owner unchanged
    expect(await purchaseStore.getPurchasesByUserId('a')).toHaveLength(1);
    expect(await purchaseStore.getPurchasesByUserId('b')).toHaveLength(0);
  });

  it('reassignPurchase transfers ownership to a new userId', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1' }));
    expect(await purchaseStore.reassignPurchase('t1', 'b')).toBe(true);
    expect(await purchaseStore.getPurchasesByUserId('a')).toHaveLength(0);
    expect(await purchaseStore.getPurchasesByUserId('b')).toHaveLength(1);
    // now saving as 'b' is idempotent, 'a' is rejected
    await purchaseStore.savePurchase(makePurchase({ userId: 'b', transactionId: 't1' }));
    await expect(
      purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1' })),
    ).rejects.toMatchObject({ code: 'TRANSACTION_BELONGS_TO_OTHER_USER' });
  });

  it('reassignPurchase returns false for unknown transaction', async () => {
    expect(await purchaseStore.reassignPurchase('nope', 'a')).toBe(false);
  });

  it('deletePurchases removes matching rows', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1', productId: 'pass' }));
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't2', productId: 'pass' }));
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't3', productId: 'other' }));
    const deleted = await purchaseStore.deletePurchases('a', 'pass');
    expect(deleted).toBe(2);
    expect(await purchaseStore.getPurchasesByUserId('a')).toHaveLength(1);
  });

  it('deletePurchaseByTransactionId removes only the matching row', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't1', productId: 'coins' }));
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 't2', productId: 'coins' }));
    expect(await purchaseStore.deletePurchaseByTransactionId('t1')).toBe(true);
    const remaining = await purchaseStore.getPurchasesByUserId('a');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].transactionId).toBe('t2');
    expect(await purchaseStore.getPurchaseByTransactionId('t1')).toBeNull();
  });

  it('deletePurchaseByTransactionId returns false for unknown transaction', async () => {
    expect(await purchaseStore.deletePurchaseByTransactionId('nope')).toBe(false);
  });

  it('deletePurchaseByTransactionId removes the user index when last row is gone', async () => {
    await purchaseStore.savePurchase(makePurchase({ userId: 'a', transactionId: 'only' }));
    expect(await purchaseStore.deletePurchaseByTransactionId('only')).toBe(true);
    expect(await purchaseStore.getPurchasesByUserId('a')).toEqual([]);
  });
});

describe('InMemory metrics aggregates', () => {
  it('equal the reducers over listAll()', async () => {
    const store = new InMemorySubscriptionStore();
    const purchaseStore = new InMemoryPurchaseStore();
    const now = new Date('2026-06-15T00:00:00.000Z');
    const statuses = ['active', 'grace_period', 'expired', 'canceled'] as const;
    for (let i = 0; i < 40; i++) {
      await store.save({
        originalTransactionId: `tx-${i}`,
        userId: `u-${i % 7}`,
        productId: i % 3 === 0 ? 'pro_yearly' : 'pro_monthly',
        platform: i % 2 === 0 ? 'apple' : 'google',
        status: statuses[i % 4]!,
        purchasedAt: new Date(Date.UTC(2026, 3, 1 + (i % 30))).toISOString(),
        expiresAt: new Date(Date.UTC(2026, 4, 1 + (i % 60))).toISOString(),
        willRenew: true,
      });
      // One buyer per purchase: a user may own a given non-consumable only once.
      await purchaseStore.savePurchase({
        userId: `buyer-${i}`,
        productId: i % 4 === 0 ? 'coins' : 'lifetime',
        platform: i % 2 === 0 ? 'apple' : 'google',
        type: i % 4 === 0 ? 'consumable' : 'non_consumable',
        transactionId: `p-${i}`,
        purchasedAt: new Date(Date.UTC(2026, 3, 1 + (i % 30))).toISOString(),
        quantity: 1,
      });
    }
    const query = {
      from: new Date('2026-04-05T00:00:00Z'),
      to: new Date('2026-06-20T00:00:00Z'),
      groupBy: 'day' as const,
    };
    const subs = await store.listAll();
    const purchases = await purchaseStore.listAll();

    expect(await store.aggregateActive(now)).toEqual(aggregateActiveSubscriptions(subs, now.getTime()));
    expect(await store.aggregateStarted(query)).toEqual(
      aggregateRange(subs, rangeOptions(query, SUBSCRIPTIONS_STARTED)),
    );
    expect(await store.aggregateExpired(query)).toEqual(
      aggregateRange(subs, rangeOptions(query, SUBSCRIPTIONS_EXPIRED)),
    );
    expect(await purchaseStore.aggregateNonConsumable()).toEqual(aggregateNonConsumablePurchases(purchases));
    expect(await purchaseStore.aggregateStarted(query)).toEqual(
      aggregateRange(purchases, rangeOptions(query, PURCHASES_STARTED)),
    );
  });
});
