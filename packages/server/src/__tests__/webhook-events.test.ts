import { describe, expect, it, vi } from 'vitest';
import { CacheWebhookEventStore, InMemoryWebhookEventStore } from '../webhook-events.js';
import { InMemoryCacheAdapter } from '../cache.js';

describe('InMemoryWebhookEventStore', () => {
  it('expires IDs beyond the sweep budget without deleting their fresh replacements', async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryWebhookEventStore(1);
      for (let i = 0; i < 512; i++) await store.markIfNew('google', String(i));
      vi.advanceTimersByTime(1001);
      expect(await store.markIfNew('google', '511')).toBe(true);
      for (let i = 0; i < 10; i++) await store.markIfNew('google', 'next' + i);
      expect(await store.markIfNew('google', '511')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns true the first time, false on retry', async () => {
    const store = new InMemoryWebhookEventStore();
    expect(await store.markIfNew('apple', 'uuid-1')).toBe(true);
    expect(await store.markIfNew('apple', 'uuid-1')).toBe(false);
  });

  it('keys by provider so apple/google ids never collide', async () => {
    const store = new InMemoryWebhookEventStore();
    expect(await store.markIfNew('apple', 'shared')).toBe(true);
    expect(await store.markIfNew('google', 'shared')).toBe(true);
  });

  it('expires entries after the TTL', async () => {
    // Fake timers instead of a real 1100ms sleep — the store's expiry is
    // driven by Date.now(), which vitest's fake timers cover, and the real
    // sleep flaked under CI load.
    vi.useFakeTimers();
    try {
      const store = new InMemoryWebhookEventStore(1); // 1-second TTL
      expect(await store.markIfNew('apple', 'uuid-1')).toBe(true);
      vi.advanceTimersByTime(1100);
      // Re-eligible after expiry — Apple/Google retries beyond the window are
      // effectively new events, which is the intended behavior.
      expect(await store.markIfNew('apple', 'uuid-1')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('CacheWebhookEventStore', () => {
  it('uses any CacheAdapter for cluster-shared dedupe', async () => {
    const cache = new InMemoryCacheAdapter();
    const store = new CacheWebhookEventStore(cache);
    expect(await store.markIfNew('google', 'msg-1')).toBe(true);
    expect(await store.markIfNew('google', 'msg-1')).toBe(false);

    // A second store backed by the same cache sees the prior write — this is
    // the multi-instance idempotency guarantee we ship.
    const store2 = new CacheWebhookEventStore(cache);
    expect(await store2.markIfNew('google', 'msg-1')).toBe(false);
  });
});

describe('unmark — failed processing must not eat the retry', () => {
  // The webhook routes call unmark when processing fails after markIfNew, so
  // the source's retry is processed instead of being deduped into a dropped
  // lifecycle event (refund lost, etc.).
  it('InMemoryWebhookEventStore: unmarked id is treated as new again', async () => {
    const store = new InMemoryWebhookEventStore();
    expect(await store.markIfNew('apple', 'uuid-fail')).toBe(true);
    await store.unmark('apple', 'uuid-fail');
    expect(await store.markIfNew('apple', 'uuid-fail')).toBe(true);
  });

  it('CacheWebhookEventStore: unmarked id is treated as new again', async () => {
    const store = new CacheWebhookEventStore(new InMemoryCacheAdapter());
    expect(await store.markIfNew('google', 'msg-fail')).toBe(true);
    await store.unmark('google', 'msg-fail');
    expect(await store.markIfNew('google', 'msg-fail')).toBe(true);
  });

  it('unmark only affects the given provider/id pair', async () => {
    const store = new InMemoryWebhookEventStore();
    await store.markIfNew('apple', 'shared-id');
    await store.markIfNew('google', 'shared-id');
    await store.unmark('apple', 'shared-id');
    expect(await store.markIfNew('apple', 'shared-id')).toBe(true);
    expect(await store.markIfNew('google', 'shared-id')).toBe(false);
  });
});
