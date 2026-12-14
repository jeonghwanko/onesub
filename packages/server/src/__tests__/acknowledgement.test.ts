import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import IORedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import { GoogleAcknowledgements, createOneSubMiddleware } from '../index.js';
import { RedisPurchaseStore, RedisSubscriptionStore } from '../stores/redis.js';
import { createPurchaseService } from '../services/purchase.js';
import { createSubscriptionService } from '../services/subscription.js';
import * as google from '../providers/google.js';

const config = {
  database: { url: '' },
  google: { packageName: 'default', serviceAccountKey: 'unused' },
  apps: [{ id: 'second', google: { packageName: 'second.package', serviceAccountKey: 'key' } }],
};
const input = {
  platform: 'google' as const, appId: 'second', receipt: 'secret', userId: 'user', productId: 'sku',
};
const purchasedAt = '2026-05-01T00:00:00.000Z';

describe('Google acknowledgement recovery', () => {
  let redis: Redis;
  let worker: GoogleAcknowledgements;

  beforeEach(async () => {
    redis = new IORedisMock() as unknown as Redis;
    await redis.flushall();
    worker = new GoogleAcknowledgements();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.spyOn(google, 'performGoogleAction').mockResolvedValue(true);
    vi.spyOn(google, 'validateGoogleProductReceipt').mockResolvedValue({ transactionId: 'order', purchasedAt });
  });

  afterEach(async () => {
    await worker.close();
    redis.disconnect();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('refuses to silently downgrade to memory', () => {
    expect(() => createOneSubMiddleware({ database: { url: '' }, googleAcknowledgements: worker }))
      .toThrow(/durable stores/);
  });

  it.each(['consumable', 'non_consumable'] as const)('recovers a %s on a fresh worker and retries failures', async (type) => {
    const validate = createPurchaseService(config, new RedisPurchaseStore(redis), true);
    expect((await validate({ ...input, type })).action).toBe('new');
    expect((await validate({ ...input, type })).action).toBe('restored');
    expect(google.performGoogleAction).not.toHaveBeenCalled();

    const box = new RedisPurchaseStore(redis).googleOutbox;
    vi.mocked(google.performGoogleAction).mockResolvedValueOnce(false);
    worker.start(config, box);
    await worker.close();
    expect(google.performGoogleAction).toHaveBeenCalledWith(
      type === 'consumable' ? 'consume' : 'product', 'secret', 'sku', config.apps[0]!.google,
    );
    expect(await box.lease()).toBeUndefined();
    vi.advanceTimersByTime(120_001);
    worker = new GoogleAcknowledgements();
    worker.start(config, box);
    await worker.close();
    expect(google.performGoogleAction).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(120_001);
    expect(await box.lease()).toBeUndefined();
  });

  it('never sends a queued subscription to replacement credentials for another package', async () => {
    vi.spyOn(google, 'validateGoogleReceiptOrThrow').mockResolvedValue({
      originalTransactionId: 'otx', status: 'active', expiresAt: '2030-01-01T00:00:00.000Z',
      platform: 'google', userId: '', productId: 'sku', purchasedAt, willRenew: true,
    });
    const store = new RedisSubscriptionStore(redis);
    await createSubscriptionService(config, store, true)(input);
    worker.start({ ...config, apps: [] }, store.googleOutbox);
    await worker.close();
    expect(google.performGoogleAction).not.toHaveBeenCalled();
    vi.advanceTimersByTime(120_001);
    worker = new GoogleAcknowledgements();
    worker.start(config, store.googleOutbox);
    await worker.close();
    expect(google.performGoogleAction).toHaveBeenCalledWith('subscription', 'secret', 'sku', config.apps[0]!.google);
  });
});
