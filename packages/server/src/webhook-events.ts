import type { CacheAdapter } from './cache.js';

/**
 * Pluggable webhook-event idempotency store.
 *
 * Apple sends `notificationUUID` and Google Pub/Sub sends `messageId` — both
 * are guaranteed unique per notification. Apple/Google will retry on any
 * non-2xx response (Apple: ~3 days, Google: configurable Pub/Sub policy), so
 * the same notification can hit our handler multiple times if the previous
 * response timed out, the DB was briefly down, etc. We must not double-apply
 * state changes (extra subscription days, refunded purchase being deleted
 * twice, consumption response being PUT twice).
 *
 * `markIfNew` returns `true` when the caller should process the event,
 * `false` when it has been seen before. Implementations decide retention —
 * once-seen IDs are kept long enough that retries from the source can't beat
 * the TTL (we recommend ≥ 7 days).
 */
export interface WebhookEventStore {
  /**
   * Atomically register the given event id. Returns `true` if it's new (first
   * time we've seen it), `false` if it was already seen.
   *
   * `provider` lets us key by source so Apple's notificationUUID and Google's
   * messageId never collide.
   */
  markIfNew(provider: 'apple' | 'google', eventId: string): Promise<boolean>;

  /**
   * Forget a previously marked event id. Called by the webhook routes when
   * processing fails AFTER `markIfNew` succeeded (e.g. the store was briefly
   * down) — without it, the source's retry would be deduped and the lifecycle
   * event permanently dropped. Optional for backward compatibility with
   * custom implementations.
   */
  unmark?(provider: 'apple' | 'google', eventId: string): Promise<void>;
}

/**
 * Best-effort unmark used by the webhook routes when INLINE processing fails
 * after `markIfNew` succeeded — without it the source's retry (Apple/Google
 * both retry on 5xx) would be deduped and the lifecycle event dropped forever.
 *
 * No-ops when the store is absent, the store doesn't implement `unmark`, or
 * no event id was marked. Swallows its own errors: a failing unmark must not
 * mask the original processing error that triggered it.
 *
 * NOTE — only the inline path (and a failed `enqueue()`) calls this. When a
 * webhook queue is configured and the job was durably enqueued, handler
 * failures are retried by the QUEUE, not the source; unmarking there would
 * let a source retry race the queue's retries and double-apply the event.
 */
export async function unmarkWebhookEvent(
  store: WebhookEventStore | undefined,
  provider: 'apple' | 'google',
  eventId: string | undefined,
): Promise<void> {
  if (!store?.unmark || typeof eventId !== 'string') return;
  try {
    await store.unmark(provider, eventId);
  } catch {
    /* best-effort */
  }
}

/** Default 7-day retention — covers Apple's 3-day retry window plus headroom. */
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * In-memory implementation. Suitable for single-instance dev/test; for
 * production multi-instance use the Redis or Postgres variants so retries to
 * other nodes are still deduped.
 */
export class InMemoryWebhookEventStore implements WebhookEventStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlSeconds = DEFAULT_TTL_SECONDS) {}

  async markIfNew(provider: 'apple' | 'google', eventId: string): Promise<boolean> {
    const now = Date.now();
    this.evictExpired(now);
    const key = `${provider}:${eventId}`;
    const expiry = this.seen.get(key);
    if (expiry !== undefined) {
      // The requested ID may be past the cleanup budget or out of order
      // after a wall-clock adjustment. Always check its own deadline.
      if (expiry >= now) return false;
      this.seen.delete(key);
    }
    this.seen.set(key, now + this.ttlSeconds * 1000);
    return true;
  }

  async unmark(provider: 'apple' | 'google', eventId: string): Promise<void> {
    this.seen.delete(`${provider}:${eventId}`);
  }

  private evictExpired(now: number): void {
    // Map iterates in insertion order and TTL is fixed for this store.
    // Stop at the first live entry and amortize a large expiry burst.
    let budget = 64;
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt >= now) break;
      this.seen.delete(key);
      if (--budget === 0) break;
    }
  }
}

/**
 * Cache-backed implementation — works with any `CacheAdapter`.
 *
 * Uses a `get` → `set` sequence, which is **not** atomic under concurrent
 * retries: two simultaneous calls for the same id can both read null and
 * both return `true`. The downstream store PKs / BullMQ jobId dedup catch
 * this worst case.
 *
 * For Redis deployments prefer `RedisWebhookEventStore` (from
 * `@onesub/server`) which uses a single `SET NX` command and is fully
 * atomic.
 */
export class CacheWebhookEventStore implements WebhookEventStore {
  constructor(
    private readonly cache: CacheAdapter,
    private readonly ttlSeconds = DEFAULT_TTL_SECONDS,
  ) {}

  async markIfNew(provider: 'apple' | 'google', eventId: string): Promise<boolean> {
    const key = `webhook:event:${provider}:${eventId}`;
    const existing = await this.cache.get<string>(key);
    if (existing) return false;
    await this.cache.set(key, '1', this.ttlSeconds);
    return true;
  }

  async unmark(provider: 'apple' | 'google', eventId: string): Promise<void> {
    await this.cache.del(`webhook:event:${provider}:${eventId}`);
  }
}
