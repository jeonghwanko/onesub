import assert from 'node:assert/strict';
import Redis from 'ioredis';
import * as server from '@onesub/server';
import {
  PostgresSubscriptionStore, PostgresPurchaseStore, RedisSubscriptionStore, RedisPurchaseStore,
} from '@onesub/server';

export async function connect(backend) {
  assert(['redis', 'postgres'].includes(backend));
  const url = process.env['ONESUB_BENCH_' + backend.toUpperCase()];
  const tenant = process.env.ONESUB_BENCH_TENANT;
  if (tenant) assert.match(tenant, /^[a-z][a-z0-9_]{0,47}$/);
  assert(url && new URL(url).hostname === '127.0.0.1', 'Use an isolated local test database');
  if (backend === 'redis') {
    const client = new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: 5000 });
    await client.ping();
    const prefix = tenant ? 'tenant:' + tenant + ':' : '';
    return {
      redis: client,
      subs: new RedisSubscriptionStore(client, prefix), purchases: new RedisPurchaseStore(client, prefix),
      close: () => client.quit(),
    };
  }
  // Older comparison builds only accept connection strings.
  const pool = server.PostgresPool ? new server.PostgresPool(url, {}, tenant) : undefined;
  const subs = new PostgresSubscriptionStore(pool ?? url);
  const purchases = new PostgresPurchaseStore(pool ?? url);
  return { subs, purchases, close: () => pool ? pool.close() : Promise.all([subs.close(), purchases.close()]) };
}
