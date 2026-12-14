import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import express from 'express';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import { ROUTES, PURCHASE_TYPE } from '@onesub/shared';
import { createTenantMiddleware, generateTenantKey, PostgresPool, PostgresPurchaseStore,
  PostgresSubscriptionStore, RedisPurchaseStore, RedisSubscriptionStore, type TenantApp } from '../index.js';
import { checkTenantIsolation } from './store-contract.js';

const alpha = process.env['ONESUB_TEST_TENANT_A'];
const beta = process.env['ONESUB_TEST_TENANT_B'];
const realRedis = process.env['ONESUB_TEST_REDIS'];

function app(id: string, storage: TenantApp['storage'] = { kind: 'memory' }): TenantApp {
  return { id, storage, apiKey: generateTenantKey(), adminSecret: generateTenantKey(),
    google: { packageName: 'org.example.' + id, mockMode: true } };
}

describe('isolated middleware', () => {
  it('retries full IAP reversals only for the addressed tenant before deleting the order', async () => {
    const a = app('alpha'), b = app('beta');
    const calls: string[] = [];
    a.onPurchaseReversal = async event => {
      calls.push(event.platform + ':' + event.transactionId);
      if (calls.length === 1) throw Error('offline');
    };
    const service = await createTenantMiddleware({ apps: [a, b] });
    const api = request(express().use(service.router));
    try {
      const order = await api.post('/alpha' + ROUTES.VALIDATE_PURCHASE).set('x-onesub-api-key', a.apiKey)
        .send({ platform: 'google', receipt: 'token', productId: 'pack', userId: 'alice',
          type: PURCHASE_TYPE.CONSUMABLE }).expect(200);
      const orderId = order.body.purchase.transactionId;
      const status = async () => (await api.get('/alpha' + ROUTES.PURCHASE_STATUS + '?userId=alice')
        .set('x-onesub-api-key', a.apiKey).expect(200)).body.purchases;
      const push = (id: string, refundType = 1) => api.post('/' + id + ROUTES.WEBHOOK_GOOGLE)
        .send({ message: { messageId: 'refund-' + refundType, data: Buffer.from(JSON.stringify({
          packageName: 'org.example.' + id, eventTimeMillis: String(Date.now()),
          voidedPurchaseNotification: { purchaseToken: 'token', orderId, productType: 2, refundType },
        })).toString('base64') } });
      await push('beta').expect(200);
      await push('alpha', 2).expect(200);
      expect(await status()).toHaveLength(1);
      expect(calls).toEqual([]);
      await push('alpha').expect(500);
      expect(await status()).toHaveLength(1);
      await push('alpha').expect(200);
      await push('alpha').expect(200);
      expect(await status()).toEqual([]);
      expect(calls).toEqual(['google:' + orderId, 'google:' + orderId]);
    } finally { await service.close(); }
  });

  it('rejects shared secrets, ambiguous aliases, invalid scopes and incomplete push auth', async () => {
    const a = app('alpha');
    for (const other of [
      { ...app('beta'), apiKey: a.adminSecret }, { ...app('beta'), google: a.google },
      app('alpha:other'), { ...app('beta'), google: { packageName: 'org.example.b' } },
    ]) await expect(createTenantMiddleware({ apps: [a, other] })).rejects.toThrow();
  });

  it('isolates admin operations, global admin selection and sandbox overrides', async () => {
    const a = app('alpha'), b = app('beta'), globalAdminSecret = generateTenantKey();
    const service = await createTenantMiddleware({ apps: [a, b], globalAdminSecret });
    const api = request(express().use(service.router));
    const path = ROUTES.ADMIN_TEST_OVERRIDES;
    try {
      await api.put('/alpha' + path + '/alice').set('x-admin-secret', a.adminSecret)
        .send({ entitled: true }).expect(200);
      await api.get('/beta' + path).set('x-admin-secret', a.adminSecret).expect(401);
      await api.get('/beta' + path).set('x-onesub-api-key', b.apiKey).expect(401);
      await api.get('/beta' + path).set('x-admin-secret', globalAdminSecret).expect(200, { overrides: [] });
      await api.get('/alpha' + path).set('x-admin-secret', globalAdminSecret)
        .expect(200, { overrides: [{ userId: 'alice', entitled: true }] });
    } finally { await service.close(); }
  });

  it('rejects a sibling Apple bundle even on an existing lifetime restore', async () => {
    const a = { ...app('alpha'), apple: { bundleId: 'com.example.alpha', mockMode: true } };
    const service = await createTenantMiddleware({ apps: [a] });
    const api = request(express().use(service.router));
    const buy = (receipt: string) => api.post('/alpha' + ROUTES.VALIDATE_PURCHASE)
      .set('x-onesub-api-key', a.apiKey).send({ appId: 'alpha', platform: 'apple',
        receipt, userId: 'alice', productId: 'premium', type: PURCHASE_TYPE.NON_CONSUMABLE });
    try {
      await buy('original').expect(200);
      const payload = Buffer.from(JSON.stringify({ bundleId: 'com.example.beta' })).toString('base64url');
      await buy('header.' + payload + '.signature').expect(403);
    } finally { await service.close(); }
  });

  for (const kind of ['memory', 'redis', 'postgres'] as const) {
    it.skipIf(kind === 'postgres' && !(alpha && beta))(
      kind + ' isolates identical users, transactions, products, notifications and refunds', async () => {
        const redis = kind === 'redis' ? new RedisMock() as unknown as Redis : undefined;
        const a = app('alpha', kind === 'postgres' ? { kind, url: alpha! } : { kind });
        const b = app('beta', kind === 'postgres' ? { kind, url: beta! } : { kind });
        const service = await createTenantMiddleware({ apps: [a, b], redis });
        const api = request(express().use(service.router));
        const userId = randomUUID();
        const body = { platform: 'google', receipt: userId, productId: 'premium', userId };
        const key = 'x-onesub-api-key';
        const status = ROUTES.STATUS + '?userId=' + userId;
        const push = (id: string) => ({ message: { messageId: userId, data: Buffer.from(JSON.stringify({
          packageName: 'org.example.' + id, eventTimeMillis: String(Date.now() + 5000),
          voidedPurchaseNotification: { purchaseToken: userId, orderId: 'order', productType: 1, refundType: 1 },
        })).toString('base64') } });
        try {
          await api.get('/unknown' + status).set(key, a.apiKey).expect(404);
          await api.get('/beta' + status).set(key, a.apiKey).expect(401);
          await api.get('/beta' + status + '&appId=alpha').set(key, b.apiKey).expect(403);
          await api.post('/alpha' + ROUTES.VALIDATE).set(key, a.apiKey)
            .send({ ...body, appId: 'beta' }).expect(403);
          await api.post('/alpha' + ROUTES.VALIDATE).set(key, a.apiKey)
            .send({ ...body, appId: 'org.example.alpha' }).expect(200);
          expect((await api.get('/beta' + status).set(key, b.apiKey).expect(200)).body.active).toBe(false);
          await api.post('/beta' + ROUTES.VALIDATE).set(key, b.apiKey).send(body).expect(200);
          const purchases = await Promise.all([a, b].map(t => api.post('/' + t.id + ROUTES.VALIDATE_PURCHASE)
            .set(key, t.apiKey).send({ ...body, type: PURCHASE_TYPE.NON_CONSUMABLE }).expect(200)));
          expect(purchases.map(r => r.body.action)).toEqual(['new', 'new']);
          await api.post('/alpha' + ROUTES.WEBHOOK_GOOGLE).send(push('beta')).expect(400);
          for (const tenant of [a, b]) {
            const prefix = '/' + tenant.id;
            expect((await api.get(prefix + status).set(key, tenant.apiKey).expect(200)).body.active).toBe(true);
            await api.post(prefix + ROUTES.WEBHOOK_GOOGLE).send(push(tenant.id)).expect(200);
            expect((await api.get(prefix + status).set(key, tenant.apiKey).expect(200)).body.active).toBe(false);
          }
        } finally { await service.close(); redis?.disconnect(); }
      });
  }

  it.skipIf(!alpha || !beta)('enforces RLS for direct SQL, validates pool identity and scopes the outbox', async () => {
    const a = new PostgresPool(alpha!, {}, 'alpha'), b = new PostgresPool(beta!, {}, 'beta');
    try {
      await expect(createTenantMiddleware({ apps: [app('beta', { kind: 'postgres', url: alpha! })] }))
        .rejects.toThrow(/login or RLS/);
      await checkTenantIsolation([a, b].map(pool => ({
        subs: new PostgresSubscriptionStore(pool), purchases: new PostgresPurchaseStore(pool),
      })));
      expect((await a.query("SELECT * FROM onesub_mt.onesub_subscriptions WHERE app_id = 'beta'")).rows).toEqual([]);
      await expect(a.query("INSERT INTO onesub_mt.onesub_google_jobs(app_id,payload) VALUES ('beta','{}')"))
        .rejects.toMatchObject({ code: '42501' });
    } finally { await Promise.all([a.close(), b.close()]); }
  });

  it('scopes Redis Lua writes, owner rebinding, indexes and outbox', async () => {
    const redis = realRedis ? new (await import('ioredis')).Redis(realRedis) : new RedisMock() as unknown as Redis;
    try {
      const run = randomUUID();
      await checkTenantIsolation(['a', 'b'].map(id => ({
        subs: new RedisSubscriptionStore(redis, run + ':' + id + ':'),
        purchases: new RedisPurchaseStore(redis, run + ':' + id + ':'),
      })));
    } finally { redis.disconnect(); }
  });
});
