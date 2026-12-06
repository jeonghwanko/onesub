/**
 * Read-only metrics endpoints — admin-gated aggregations over Subscription +
 * PurchaseStore data.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import type {
  MetricsActiveResponse,
  MetricsCountResponse,
  OneSubServerConfig,
  PurchaseInfo,
  SubscriptionInfo,
} from '@onesub/shared';
import { SUBSCRIPTION_STATUS } from '@onesub/shared';
import { createOneSubMiddleware, InMemorySubscriptionStore, InMemoryPurchaseStore } from '../index.js';
import { aggregateActiveSubscriptions } from '../metrics-aggregate.js';
import type { SubscriptionStore } from '../store.js';

// ── helpers ─────────────────────────────────────────────────────────────────

function sub(overrides?: Partial<SubscriptionInfo>): SubscriptionInfo {
  return {
    userId: 'u',
    productId: 'pro_monthly',
    platform: 'apple',
    status: 'active',
    expiresAt: '2099-01-01T00:00:00.000Z',
    purchasedAt: '2026-04-01T00:00:00.000Z',
    originalTransactionId: `orig_${Math.random()}`,
    willRenew: true,
    ...overrides,
  };
}

function purchase(overrides?: Partial<PurchaseInfo>): PurchaseInfo {
  return {
    userId: 'u',
    productId: 'lifetime_pass',
    platform: 'apple',
    type: 'non_consumable',
    transactionId: `tx_${Math.random()}`,
    purchasedAt: '2026-04-01T00:00:00.000Z',
    quantity: 1,
    ...overrides,
  };
}

interface TestServer {
  get: <T,>(path: string, headers?: Record<string, string>) => Promise<{ status: number; body: T }>;
}

function spinUp(handler: express.Express): TestServer {
  return {
    async get<T>(path: string, headers?: Record<string, string>): Promise<{ status: number; body: T }> {
      const httpServer = handler.listen(0);
      const port = (httpServer.address() as { port: number }).port;
      try {
        const resp = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
        const text = await resp.text();
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* keep as text */ }
        return { status: resp.status, body: parsed as T };
      } finally {
        await new Promise<void>((r) => httpServer.close(() => r()));
      }
    },
  };
}

/**
 * Wrap one method on a live store instance and count how often it is called.
 * The router holds a reference to the same object and resolves the method at
 * call time, so patching after `buildServer` is observed by the handlers.
 */
function countCalls<T extends object, K extends keyof T>(target: T, method: K): () => number {
  let calls = 0;
  const original = target[method] as unknown as (...args: unknown[]) => unknown;
  (target as Record<K, unknown>)[method] = (...args: unknown[]) => {
    calls++;
    return original.apply(target, args);
  };
  return () => calls;
}

/**
 * Count every way the route can read a subscription store for metrics: the
 * full-table fallback and the store's own aggregates. The in-memory store
 * implements the aggregates, so caching is observed through them.
 */
function countStoreReads(store: SubscriptionStore): () => number {
  const counters = (
    ['listAll', 'aggregateActive', 'aggregateStarted', 'aggregateExpired'] as const
  )
    .filter((method) => typeof store[method] === 'function')
    .map((method) => countCalls(store, method));
  return () => counters.reduce((n, read) => n + read(), 0);
}

/**
 * A store with only the required interface: no optional aggregates. Stands in
 * for a custom store written before the aggregates existed.
 */
function withoutAggregates(inner: InMemorySubscriptionStore): SubscriptionStore {
  return {
    save: (s) => inner.save(s),
    getByUserId: (u) => inner.getByUserId(u),
    getByTransactionId: (t) => inner.getByTransactionId(t),
    getAllByUserId: (u) => inner.getAllByUserId(u),
    listAll: () => inner.listAll(),
    listFiltered: (o) => inner.listFiltered(o),
  };
}

function buildServer(opts: {
  adminSecret?: string;
  subs?: SubscriptionInfo[];
  purchases?: PurchaseInfo[];
  metricsCacheTtlSeconds?: number;
}) {
  const store = new InMemorySubscriptionStore();
  const purchaseStore = new InMemoryPurchaseStore();
  const config: OneSubServerConfig = {
    apple: { bundleId: 'com.example.app', skipJwsVerification: true },
    database: { url: '' },
    adminSecret: opts.adminSecret,
    ...(opts.metricsCacheTtlSeconds !== undefined
      ? { metricsCacheTtlSeconds: opts.metricsCacheTtlSeconds }
      : {}),
  };
  const app = express();
  app.use(createOneSubMiddleware({ ...config, store, purchaseStore }));
  return { store, purchaseStore, server: spinUp(app) };
}

const SECRET = 's3cr3t';
const AUTH = { 'x-admin-secret': SECRET };

// ─────────────────────────────────────────────────────────────────────────────
// Auth gate
// ─────────────────────────────────────────────────────────────────────────────

describe('Metrics auth', () => {
  it('returns 404 (router not mounted) when adminSecret is unset', async () => {
    const { server } = buildServer({});
    const resp = await server.get<unknown>('/onesub/metrics/active');
    expect(resp.status).toBe(404);
  });

  it('returns 401 INVALID_ADMIN_SECRET when header is missing or wrong', async () => {
    const { server } = buildServer({ adminSecret: SECRET });

    const noHeader = await server.get<{ errorCode: string }>('/onesub/metrics/active');
    expect(noHeader.status).toBe(401);
    expect(noHeader.body.errorCode).toBe('INVALID_ADMIN_SECRET');

    const wrongHeader = await server.get<{ errorCode: string }>(
      '/onesub/metrics/active',
      { 'x-admin-secret': 'wrong' },
    );
    expect(wrongHeader.status).toBe(401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /onesub/metrics/active
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /onesub/metrics/active', () => {
  it('returns zeros for an empty store', async () => {
    const { server } = buildServer({ adminSecret: SECRET });
    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);
    expect(resp.status).toBe(200);
    expect(resp.body).toEqual({
      total: 0,
      activeSubscriptions: 0,
      gracePeriodSubscriptions: 0,
      nonConsumablePurchases: 0,
      byProduct: {},
      byProductPurchases: {},
      byPlatform: {},
    });
  });

  it('counts active subs + non-consumable purchases', async () => {
    const { store, purchaseStore, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'a', productId: 'pro_monthly', platform: 'apple' }));
    await store.save(sub({ userId: 'b', productId: 'pro_yearly', platform: 'google' }));
    await purchaseStore.savePurchase(purchase({ userId: 'c', platform: 'apple' }));

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.total).toBe(3);
    expect(resp.body.activeSubscriptions).toBe(2);
    expect(resp.body.nonConsumablePurchases).toBe(1);
    expect(resp.body.byProduct).toEqual({ pro_monthly: 1, pro_yearly: 1 });  // purchases not in byProduct
    expect(resp.body.byPlatform).toEqual({ apple: 2, google: 1 });
  });

  it('grace_period subs counted in activeSubscriptions AND gracePeriodSubscriptions', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'a', status: 'active' }));
    await store.save(sub({ userId: 'b', status: 'grace_period' }));

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.activeSubscriptions).toBe(2);
    expect(resp.body.gracePeriodSubscriptions).toBe(1);
  });

  it('on_hold / paused / canceled / expired subs NOT counted', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    for (const status of ['on_hold', 'paused', 'canceled', 'expired'] as const) {
      await store.save(sub({ userId: status, status }));
    }
    await store.save(sub({ userId: 'real_active', status: 'active' }));

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.activeSubscriptions).toBe(1);
  });

  it('expired-by-time subs (status=active but expiresAt < now) NOT counted', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'past', status: 'active', expiresAt: '2024-01-01T00:00:00.000Z' }));
    await store.save(sub({ userId: 'future', status: 'active', expiresAt: '2099-01-01T00:00:00.000Z' }));

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.activeSubscriptions).toBe(1);
  });

  it('consumable purchases NOT counted (only non_consumable contribute)', async () => {
    const { purchaseStore, server } = buildServer({ adminSecret: SECRET });
    await purchaseStore.savePurchase(purchase({ userId: 'a', type: 'consumable' }));
    await purchaseStore.savePurchase(purchase({ userId: 'b', type: 'non_consumable' }));

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.nonConsumablePurchases).toBe(1);
    expect(resp.body.total).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /onesub/metrics/started
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /onesub/metrics/started', () => {
  it('counts subs with purchasedAt within the [from, to] window', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'before', purchasedAt: '2026-03-15T00:00:00Z' }));
    await store.save(sub({ userId: 'in1',    purchasedAt: '2026-04-01T00:00:00Z' }));
    await store.save(sub({ userId: 'in2',    purchasedAt: '2026-04-15T00:00:00Z' }));
    await store.save(sub({ userId: 'after',  purchasedAt: '2026-05-15T00:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z',
      AUTH,
    );

    expect(resp.body.total).toBe(2);
    expect(resp.body.from).toBe('2026-04-01T00:00:00Z');
    expect(resp.body.to).toBe('2026-04-30T23:59:59Z');
  });

  it('aggregates by product and platform', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'a', productId: 'pro_monthly', platform: 'apple', purchasedAt: '2026-04-10T00:00:00Z' }));
    await store.save(sub({ userId: 'b', productId: 'pro_yearly', platform: 'google', purchasedAt: '2026-04-20T00:00:00Z' }));
    await store.save(sub({ userId: 'c', productId: 'pro_monthly', platform: 'google', purchasedAt: '2026-04-25T00:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z',
      AUTH,
    );

    expect(resp.body.byProduct).toEqual({ pro_monthly: 2, pro_yearly: 1 });
    expect(resp.body.byPlatform).toEqual({ apple: 1, google: 2 });
  });

  it('400 INVALID_INPUT when from/to are missing or malformed', async () => {
    const { server } = buildServer({ adminSecret: SECRET });

    const missing = await server.get<{ errorCode: string }>('/onesub/metrics/started', AUTH);
    expect(missing.status).toBe(400);

    const malformed = await server.get<{ errorCode: string }>(
      '/onesub/metrics/started?from=not-a-date&to=2026-04-30T23:59:59Z',
      AUTH,
    );
    expect(malformed.status).toBe(400);

    const reversed = await server.get<{ errorCode: string }>(
      '/onesub/metrics/started?from=2026-05-01T00:00:00Z&to=2026-04-01T00:00:00Z',
      AUTH,
    );
    expect(reversed.status).toBe(400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /onesub/metrics/expired
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /onesub/metrics/expired', () => {
  it('counts only subs where status ∈ {expired, canceled} AND expiresAt in window', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    // status active but expiresAt in window — NOT counted (not actually ended)
    await store.save(sub({ userId: 'still_active', status: 'active', expiresAt: '2026-04-15T00:00:00Z' }));
    // status expired, expiresAt in window — counted
    await store.save(sub({ userId: 'expired_in', status: 'expired', expiresAt: '2026-04-10T00:00:00Z' }));
    // status canceled (refund), expiresAt in window — counted
    await store.save(sub({ userId: 'canceled_in', status: 'canceled', expiresAt: '2026-04-20T00:00:00Z' }));
    // status expired but expiresAt before window
    await store.save(sub({ userId: 'expired_before', status: 'expired', expiresAt: '2026-03-01T00:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/expired?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z',
      AUTH,
    );

    expect(resp.body.total).toBe(2);  // expired_in + canceled_in
  });

  it('returns 0 when nothing matches', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ status: 'active' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/expired?from=2020-01-01T00:00:00Z&to=2020-12-31T23:59:59Z',
      AUTH,
    );

    expect(resp.body.total).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /onesub/metrics/{started,expired}?groupBy=day — daily bucketing
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /onesub/metrics/started?groupBy=day', () => {
  it('omits buckets when groupBy is not set (backwards compatible)', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ purchasedAt: '2026-04-15T00:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z',
      AUTH,
    );

    expect(resp.body.total).toBe(1);
    expect(resp.body.buckets).toBeUndefined();
  });

  it('returns one zero-filled bucket per UTC day across the window', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    // 3-day window: 2026-04-01 .. 2026-04-03 inclusive
    await store.save(sub({ userId: 'a', purchasedAt: '2026-04-01T03:00:00Z', originalTransactionId: 't1' }));
    await store.save(sub({ userId: 'b', purchasedAt: '2026-04-01T18:00:00Z', originalTransactionId: 't2' }));
    await store.save(sub({ userId: 'c', purchasedAt: '2026-04-03T12:00:00Z', originalTransactionId: 't3' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-03T23:59:59Z&groupBy=day',
      AUTH,
    );

    expect(resp.body.total).toBe(3);
    expect(resp.body.buckets).toEqual([
      { date: '2026-04-01', count: 2 },
      { date: '2026-04-02', count: 0 }, // gap day, zero-filled
      { date: '2026-04-03', count: 1 },
    ]);
  });

  it('snaps the first bucket to UTC midnight even when from is mid-day', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ purchasedAt: '2026-04-01T20:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      // from is 2026-04-01T15:00:00Z — same UTC day as the record
      '/onesub/metrics/started?from=2026-04-01T15:00:00Z&to=2026-04-02T15:00:00Z&groupBy=day',
      AUTH,
    );

    expect(resp.body.buckets?.[0]?.date).toBe('2026-04-01');
    expect(resp.body.buckets?.[0]?.count).toBe(1);
  });

  it('400 when groupBy is not one of the allowed values', async () => {
    const { server } = buildServer({ adminSecret: SECRET });
    const resp = await server.get<{ errorCode: string }>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-02T00:00:00Z&groupBy=hour',
      AUTH,
    );
    expect(resp.status).toBe(400);
  });

  it('400 INVALID_INPUT when groupBy=day spans more than 366 days (bucket-allocation cap)', async () => {
    const { server } = buildServer({ adminSecret: SECRET });
    const resp = await server.get<{ errorCode: string; error: string }>(
      // 10-year range — would zero-fill ~3653 daily bucket objects per request
      '/onesub/metrics/started?from=2016-01-01T00:00:00Z&to=2026-01-01T00:00:00Z&groupBy=day',
      AUTH,
    );
    expect(resp.status).toBe(400);
    expect(resp.body.errorCode).toBe('INVALID_INPUT');
    expect(resp.body.error).toContain('366');
  });

  it('a 30-day range with groupBy=day still works under the cap', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ purchasedAt: '2026-04-15T00:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z&groupBy=day',
      AUTH,
    );

    expect(resp.status).toBe(200);
    expect(resp.body.total).toBe(1);
    expect(resp.body.buckets).toHaveLength(30);
  });

  it('a >366-day range WITHOUT groupBy is still allowed (totals only, no buckets)', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ purchasedAt: '2020-06-01T00:00:00Z' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2016-01-01T00:00:00Z&to=2026-01-01T00:00:00Z',
      AUTH,
    );

    expect(resp.status).toBe(200);
    expect(resp.body.total).toBe(1);
    expect(resp.body.buckets).toBeUndefined();
  });

  it('the cap also applies to /expired and /purchases/started (shared parseRange)', async () => {
    const { server } = buildServer({ adminSecret: SECRET });
    for (const path of ['/onesub/metrics/expired', '/onesub/metrics/purchases/started']) {
      const resp = await server.get<{ errorCode: string }>(
        `${path}?from=2016-01-01T00:00:00Z&to=2026-01-01T00:00:00Z&groupBy=day`,
        AUTH,
      );
      expect(resp.status).toBe(400);
      expect(resp.body.errorCode).toBe('INVALID_INPUT');
    }
  });
});

describe('GET /onesub/metrics/expired?groupBy=day', () => {
  it('buckets expired/canceled by expiresAt UTC date', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'e1', status: 'expired', expiresAt: '2026-04-01T03:00:00Z', originalTransactionId: 'x1' }));
    await store.save(sub({ userId: 'e2', status: 'canceled', expiresAt: '2026-04-03T20:00:00Z', originalTransactionId: 'x2' }));
    // active record in window — not counted
    await store.save(sub({ userId: 'a', status: 'active', expiresAt: '2026-04-02T00:00:00Z', originalTransactionId: 'x3' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/expired?from=2026-04-01T00:00:00Z&to=2026-04-03T23:59:59Z&groupBy=day',
      AUTH,
    );

    expect(resp.body.total).toBe(2);
    expect(resp.body.buckets).toEqual([
      { date: '2026-04-01', count: 1 },
      { date: '2026-04-02', count: 0 },
      { date: '2026-04-03', count: 1 },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /onesub/metrics/active — byProductPurchases regression
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /onesub/metrics/active byProductPurchases', () => {
  it('reports non-consumable purchases under byProductPurchases (separate from byProduct)', async () => {
    const { store, purchaseStore, server } = buildServer({ adminSecret: SECRET });
    // Active subscription — should land in byProduct (subs-only)
    await store.save(sub({ userId: 'a', productId: 'pro_monthly', status: 'active' }));
    // Non-consumable purchases — must land in byProductPurchases, NOT byProduct
    await purchaseStore.savePurchase(purchase({ userId: 'b', productId: 'lifetime_pass', transactionId: 'p1' }));
    await purchaseStore.savePurchase(purchase({ userId: 'c', productId: 'lifetime_pass', transactionId: 'p2' }));
    await purchaseStore.savePurchase(purchase({ userId: 'd', productId: 'event_pack',    transactionId: 'p3' }));
    // Consumable — must NOT show in byProductPurchases (consumables aren't entitlement-relevant)
    await purchaseStore.savePurchase(purchase({ userId: 'e', productId: 'coin_500', type: 'consumable', transactionId: 'p4' }));

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.byProduct).toEqual({ pro_monthly: 1 });
    expect(resp.body.byProductPurchases).toEqual({ lifetime_pass: 2, event_pack: 1 });
  });

  it('byProductPurchases empty when there are no non-consumable purchases', async () => {
    const { server } = buildServer({ adminSecret: SECRET });
    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);
    expect(resp.body.byProductPurchases).toEqual({});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /onesub/metrics/purchases/started — non-consumable purchase timeseries
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /onesub/metrics/purchases/started', () => {
  it('counts non-consumable purchases with purchasedAt in window', async () => {
    const { purchaseStore, server } = buildServer({ adminSecret: SECRET });
    await purchaseStore.savePurchase(purchase({ userId: 'a', purchasedAt: '2026-03-15T00:00:00Z', transactionId: 'before' }));
    await purchaseStore.savePurchase(purchase({ userId: 'b', purchasedAt: '2026-04-10T00:00:00Z', transactionId: 'in1' }));
    await purchaseStore.savePurchase(purchase({ userId: 'c', purchasedAt: '2026-04-20T00:00:00Z', transactionId: 'in2' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/purchases/started?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z',
      AUTH,
    );

    expect(resp.body.total).toBe(2);
  });

  it('excludes consumables (entitlement-irrelevant)', async () => {
    const { purchaseStore, server } = buildServer({ adminSecret: SECRET });
    await purchaseStore.savePurchase(purchase({ userId: 'a', type: 'non_consumable', purchasedAt: '2026-04-10T00:00:00Z', transactionId: 'nc1' }));
    await purchaseStore.savePurchase(purchase({ userId: 'b', type: 'consumable',     purchasedAt: '2026-04-15T00:00:00Z', transactionId: 'co1' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/purchases/started?from=2026-04-01T00:00:00Z&to=2026-04-30T23:59:59Z',
      AUTH,
    );

    expect(resp.body.total).toBe(1);
    expect(resp.body.byProduct).toEqual({ lifetime_pass: 1 });
  });

  it('returns zero-filled buckets with groupBy=day', async () => {
    const { purchaseStore, server } = buildServer({ adminSecret: SECRET });
    await purchaseStore.savePurchase(purchase({ userId: 'a', purchasedAt: '2026-04-01T05:00:00Z', transactionId: 't1' }));
    await purchaseStore.savePurchase(purchase({ userId: 'b', purchasedAt: '2026-04-03T18:00:00Z', transactionId: 't2' }));

    const resp = await server.get<MetricsCountResponse>(
      '/onesub/metrics/purchases/started?from=2026-04-01T00:00:00Z&to=2026-04-03T23:59:59Z&groupBy=day',
      AUTH,
    );

    expect(resp.body.buckets).toEqual([
      { date: '2026-04-01', count: 1 },
      { date: '2026-04-02', count: 0 },
      { date: '2026-04-03', count: 1 },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Store listAll regression
// ─────────────────────────────────────────────────────────────────────────────

describe('Store listAll', () => {
  it('SubscriptionStore.listAll returns every record', async () => {
    const store = new InMemorySubscriptionStore();
    await store.save(sub({ userId: 'a', originalTransactionId: 't1' }));
    await store.save(sub({ userId: 'b', originalTransactionId: 't2' }));
    await store.save(sub({ userId: 'a', originalTransactionId: 't3' }));

    const all = await store.listAll();
    expect(all).toHaveLength(3);
  });

  it('PurchaseStore.listAll returns every record', async () => {
    const purchaseStore = new InMemoryPurchaseStore();
    await purchaseStore.savePurchase(purchase({ userId: 'a', transactionId: 'p1' }));
    await purchaseStore.savePurchase(purchase({ userId: 'b', transactionId: 'p2' }));

    const all = await purchaseStore.listAll();
    expect(all).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Response caching
//
// Each endpoint reduces the entire store, so the cache is what bounds how often
// that happens under a refreshing dashboard. These assert it from the outside:
// how many times the store was actually read to answer N requests.
// ─────────────────────────────────────────────────────────────────────────────

describe('Metrics response caching', () => {
  it('answers repeat requests without re-reading the store', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'a', originalTransactionId: 't1' }));
    const reads = countStoreReads(store);

    for (let i = 0; i < 5; i++) {
      const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);
      expect(resp.body.activeSubscriptions).toBe(1);
    }

    expect(reads()).toBe(1);
  });

  it('caches each endpoint separately', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'a', purchasedAt: '2026-04-10T00:00:00Z', originalTransactionId: 't1' }));
    const reads = countStoreReads(store);

    const range = 'from=2026-04-01T00:00:00Z&to=2026-04-30T00:00:00Z';
    await server.get(`/onesub/metrics/started?${range}`, AUTH);
    await server.get(`/onesub/metrics/expired?${range}`, AUTH);
    await server.get('/onesub/metrics/active', AUTH);
    // Repeats of all three are served from cache.
    await server.get(`/onesub/metrics/started?${range}`, AUTH);
    await server.get(`/onesub/metrics/expired?${range}`, AUTH);
    await server.get('/onesub/metrics/active', AUTH);

    expect(reads()).toBe(3);
  });

  it('does not let a different window reuse another window’s counts', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET });
    await store.save(sub({ userId: 'a', purchasedAt: '2026-04-10T00:00:00Z', originalTransactionId: 't1' }));
    await store.save(sub({ userId: 'b', purchasedAt: '2026-06-10T00:00:00Z', originalTransactionId: 't2' }));

    const april = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-04-01T00:00:00Z&to=2026-04-30T00:00:00Z',
      AUTH,
    );
    const june = await server.get<MetricsCountResponse>(
      '/onesub/metrics/started?from=2026-06-01T00:00:00Z&to=2026-06-30T00:00:00Z',
      AUTH,
    );

    expect(april.body.total).toBe(1);
    expect(june.body.total).toBe(1);
    expect(april.body.byProduct).toEqual({ pro_monthly: 1 });
  });

  it('echoes the caller’s own from/to, not the quantized cache key', async () => {
    const { server } = buildServer({ adminSecret: SECRET });
    const from = '2026-04-01T00:00:00.123Z';
    const to = '2026-04-30T00:00:00.456Z';

    const resp = await server.get<MetricsCountResponse>(
      `/onesub/metrics/started?from=${from}&to=${to}`,
      AUTH,
    );

    expect(resp.body.from).toBe(from);
    expect(resp.body.to).toBe(to);
  });

  it('reads the store on every request when the TTL is 0', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET, metricsCacheTtlSeconds: 0 });
    await store.save(sub({ userId: 'a', originalTransactionId: 't1' }));
    const reads = countStoreReads(store);

    await server.get('/onesub/metrics/active', AUTH);
    await server.get('/onesub/metrics/active', AUTH);
    await server.get('/onesub/metrics/active', AUTH);

    expect(reads()).toBe(3);
  });

  it('prefers a store’s own aggregate over reading every row', async () => {
    // Responses are identical either way, so a call count is the only way to see
    // which path ran. A store that can group server-side must not be asked for
    // its whole table.
    const store: InMemorySubscriptionStore & Pick<SubscriptionStore, 'aggregateActive'> =
      new InMemorySubscriptionStore();
    await store.save(sub({ userId: 'a', productId: 'pro_monthly', originalTransactionId: 't1' }));

    // Stand in for a SQL implementation: answer from the records without the
    // route ever calling listAll().
    let aggregateCalls = 0;
    store.aggregateActive = async (now: Date) => {
      aggregateCalls++;
      return aggregateActiveSubscriptions(await store.getAllByUserId('a'), now.getTime());
    };

    const purchaseStore = new InMemoryPurchaseStore();
    const app = express();
    app.use(
      createOneSubMiddleware({
        apple: { bundleId: 'com.example.app', skipJwsVerification: true },
        database: { url: '' },
        adminSecret: SECRET,
        metricsCacheTtlSeconds: 0,
        store,
        purchaseStore,
      }),
    );
    const server = spinUp(app);
    const fullReads = countCalls(store, 'listAll');

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.status).toBe(200);
    expect(resp.body.activeSubscriptions).toBe(1);
    expect(aggregateCalls).toBe(1);
    expect(fullReads()).toBe(0);
  });

  it('falls back to reading rows when the store has no aggregate', async () => {
    // A custom store that predates the optional aggregates must still work: the
    // route reads every row and reduces in process.
    const store = withoutAggregates(new InMemorySubscriptionStore());
    expect(store.aggregateActive).toBeUndefined();
    await store.save(sub({ userId: 'a', originalTransactionId: 't1' }));
    const app = express();
    app.use(
      createOneSubMiddleware({
        apple: { bundleId: 'com.example.app', skipJwsVerification: true },
        database: { url: '' },
        adminSecret: SECRET,
        metricsCacheTtlSeconds: 0,
        store,
        purchaseStore: new InMemoryPurchaseStore(),
      }),
    );
    const server = spinUp(app);
    const fullReads = countCalls(store, 'listAll');

    const resp = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);

    expect(resp.body.activeSubscriptions).toBe(1);
    expect(fullReads()).toBe(1);
  });

  it('built-in stores answer from their own aggregate, never listAll', async () => {
    const { store, purchaseStore, server } = buildServer({ adminSecret: SECRET, metricsCacheTtlSeconds: 0 });
    await store.save(sub({ userId: 'a', purchasedAt: '2026-04-10T00:00:00Z', originalTransactionId: 't1' }));
    const subFullReads = countCalls(store, 'listAll');
    const purchaseFullReads = countCalls(purchaseStore, 'listAll');

    const range = 'from=2026-04-01T00:00:00Z&to=2026-04-30T00:00:00Z';
    const active = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);
    const started = await server.get<MetricsCountResponse>(`/onesub/metrics/started?${range}`, AUTH);
    await server.get(`/onesub/metrics/expired?${range}`, AUTH);
    await server.get(`/onesub/metrics/purchases/started?${range}`, AUTH);

    expect(active.body.activeSubscriptions).toBe(1);
    expect(started.body.total).toBe(1);
    expect(subFullReads()).toBe(0);
    expect(purchaseFullReads()).toBe(0);
  });

  it('with the TTL disabled, a newly saved record shows up immediately', async () => {
    const { store, server } = buildServer({ adminSecret: SECRET, metricsCacheTtlSeconds: 0 });

    const before = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);
    expect(before.body.activeSubscriptions).toBe(0);

    await store.save(sub({ userId: 'a', originalTransactionId: 't1' }));

    const after = await server.get<MetricsActiveResponse>('/onesub/metrics/active', AUTH);
    expect(after.body.activeSubscriptions).toBe(1);
  });
});
