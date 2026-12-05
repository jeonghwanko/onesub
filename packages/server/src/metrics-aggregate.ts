import type {
  MetricsActiveResponse,
  MetricsBucket,
  MetricsGroupBy,
  PurchaseInfo,
  SubscriptionInfo,
} from '@onesub/shared';
import { PURCHASE_TYPE, SUBSCRIPTION_STATUS } from '@onesub/shared';
import type {
  ActiveSubscriptionAggregate,
  MetricsRangeAggregate,
  MetricsRangeQuery,
  NonConsumablePurchaseAggregate,
} from './store.js';

/**
 * In-memory reduction of store records into the metrics responses.
 *
 * Split out of the route handlers for two reasons. It was duplicated four times
 * — each range endpoint re-implemented the same window filter, the same
 * product/platform tallies, and the same zero-filled daily bucketing — and none
 * of it was reachable by a test without standing up an HTTP server. Both
 * problems go away when the reduction is a pure function of the records.
 *
 * This is deliberately store-agnostic: it is the semantics every store must
 * agree on. Postgres pushes the same counts down into SQL; the in-memory and
 * Redis stores feed their records through the accumulators below one at a time
 * (Redis in bounded `MGET` chunks), so no store has to materialize its whole
 * table as an array to answer a metrics query. The array reducers are thin
 * wrappers over the same accumulators, so there is one definition either way.
 */

/** Minimum shape the tallies need. Both `SubscriptionInfo` and `PurchaseInfo` satisfy it. */
interface Countable {
  productId: string;
  platform: string;
}

/**
 * The count-shaped part of a metrics response; the route adds `from`/`to`.
 *
 * Aliased to the store contract rather than declared separately, so the SQL
 * implementations and this reducer cannot drift into different shapes.
 */
export type RangeAggregate = MetricsRangeAggregate;

export interface RangeAggregateOptions<T> {
  /** Inclusive window bounds, ms-since-epoch. */
  fromMs: number;
  toMs: number;
  groupBy: MetricsGroupBy;
  /**
   * ISO timestamp that places a record in the window and its daily bucket —
   * `purchasedAt` for "started", `expiresAt` for "expired".
   */
  anchor: (record: T) => string;
  /** Records this rejects are ignored entirely (status / type gates). */
  include?: (record: T) => boolean;
}

const MS_PER_DAY = 86_400_000;

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * UTC `YYYY-MM-DD` for an epoch-ms instant.
 *
 * UTC keeps bucket assignment deterministic regardless of server timezone:
 * Postgres `updated_at` is UTC and `SubscriptionInfo` dates carry explicit zone
 * offsets, so a local-time key would silently shift every boundary when the
 * process moved between regions.
 */
export function utcDateKey(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Zero-filled daily series across `[fromMs, toMs]`, inclusive of both boundary
 * days. Zero-filling is what lets a chart render a flat stretch as flat rather
 * than as a gap.
 */
export function emptyDailyBuckets(fromMs: number, toMs: number): MetricsBucket[] {
  const out: MetricsBucket[] = [];
  // Snap to UTC midnight so iteration lands on calendar boundaries.
  const start = new Date(fromMs);
  start.setUTCHours(0, 0, 0, 0);
  let cur = start.getTime();
  while (cur <= toMs) {
    out.push({ date: utcDateKey(cur), count: 0 });
    cur += MS_PER_DAY;
  }
  return out;
}

/** Incremental form of a reducer: feed records with `add`, read the counts with `result`. */
export interface MetricsAccumulator<T, R> {
  add(record: T): void;
  result(): R;
}

/**
 * Accumulator behind `aggregateRange`. Stores that stream their records (Redis
 * reads them in chunks) feed this directly instead of building one big array.
 */
export function createRangeAccumulator<T extends Countable>(
  opts: RangeAggregateOptions<T>,
): MetricsAccumulator<T, RangeAggregate> {
  const byProduct: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  let total = 0;

  const buckets = opts.groupBy === 'day' ? emptyDailyBuckets(opts.fromMs, opts.toMs) : null;
  // date → index, so bucket assignment stays O(1) per record instead of a scan.
  const bucketIndex = buckets ? new Map(buckets.map((b, i) => [b.date, i])) : null;

  return {
    add(record) {
      if (opts.include && !opts.include(record)) return;
      const anchorMs = new Date(opts.anchor(record)).getTime();
      if (Number.isNaN(anchorMs)) return;
      if (anchorMs < opts.fromMs || anchorMs > opts.toMs) return;

      total++;
      bump(byProduct, record.productId);
      bump(byPlatform, record.platform);

      if (buckets && bucketIndex) {
        const idx = bucketIndex.get(utcDateKey(anchorMs));
        if (idx !== undefined) buckets[idx]!.count++;
      }
    },
    result() {
      return { total, byProduct, byPlatform, ...(buckets ? { buckets } : {}) };
    },
  };
}

/**
 * Tally records whose anchor timestamp falls inside the window.
 *
 * Records outside the window, and records rejected by `include`, contribute
 * nothing — not to `total`, not to the distributions, not to a bucket.
 */
export function aggregateRange<T extends Countable>(
  records: Iterable<T>,
  opts: RangeAggregateOptions<T>,
): RangeAggregate {
  const acc = createRangeAccumulator(opts);
  for (const record of records) acc.add(record);
  return acc.result();
}

/** A subscription counts as currently entitled: allowed status AND not yet expired. */
export function isActiveSubscription(sub: SubscriptionInfo, nowMs: number): boolean {
  const statusAllows =
    sub.status === SUBSCRIPTION_STATUS.ACTIVE || sub.status === SUBSCRIPTION_STATUS.GRACE_PERIOD;
  return statusAllows && new Date(sub.expiresAt).getTime() > nowMs;
}

/** A subscription counts as ended: the store recorded it expired or canceled. */
export function isEndedSubscription(sub: SubscriptionInfo): boolean {
  return (
    sub.status === SUBSCRIPTION_STATUS.EXPIRED || sub.status === SUBSCRIPTION_STATUS.CANCELED
  );
}

/** Non-consumables grant an ongoing right; consumables are a spent resource. */
export function isNonConsumable(purchase: PurchaseInfo): boolean {
  return purchase.type === PURCHASE_TYPE.NON_CONSUMABLE;
}

/**
 * Point-in-time entitlement snapshot.
 *
 * `byProduct` is subscriptions-only and `byProductPurchases` is
 * non-consumables-only, so a dashboard can show "subscription mix" and
 * "lifetime mix" as separate panels. `byPlatform` deliberately spans both —
 * it answers "where are my paying users", which is not a per-kind question.
 */
export function aggregateActive(
  subs: Iterable<SubscriptionInfo>,
  purchases: Iterable<PurchaseInfo>,
  nowMs: number,
): MetricsActiveResponse {
  return composeActiveResponse(
    aggregateActiveSubscriptions(subs, nowMs),
    aggregateNonConsumablePurchases(purchases),
  );
}

/**
 * Subscription half of the active snapshot.
 *
 * Split from the purchase half so the metrics route can take each from its own
 * store's SQL aggregate, or fall back to this, independently — a deployment can
 * have a Postgres subscription store and a custom purchase store.
 */
export function aggregateActiveSubscriptions(
  subs: Iterable<SubscriptionInfo>,
  nowMs: number,
): ActiveSubscriptionAggregate {
  const acc = createActiveSubscriptionAccumulator(nowMs);
  for (const sub of subs) acc.add(sub);
  return acc.result();
}

/** Accumulator behind `aggregateActiveSubscriptions`. */
export function createActiveSubscriptionAccumulator(
  nowMs: number,
): MetricsAccumulator<SubscriptionInfo, ActiveSubscriptionAggregate> {
  const byProduct: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  let active = 0;
  let gracePeriod = 0;

  return {
    add(sub) {
      if (!isActiveSubscription(sub, nowMs)) return;
      active++;
      if (sub.status === SUBSCRIPTION_STATUS.GRACE_PERIOD) gracePeriod++;
      bump(byProduct, sub.productId);
      bump(byPlatform, sub.platform);
    },
    result() {
      return { active, gracePeriod, byProduct, byPlatform };
    },
  };
}

/** Purchase half of the active snapshot. */
export function aggregateNonConsumablePurchases(
  purchases: Iterable<PurchaseInfo>,
): NonConsumablePurchaseAggregate {
  const acc = createNonConsumableAccumulator();
  for (const purchase of purchases) acc.add(purchase);
  return acc.result();
}

/** Accumulator behind `aggregateNonConsumablePurchases`. */
export function createNonConsumableAccumulator(): MetricsAccumulator<
  PurchaseInfo,
  NonConsumablePurchaseAggregate
> {
  const byProduct: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  let total = 0;

  return {
    add(purchase) {
      if (!isNonConsumable(purchase)) return;
      total++;
      bump(byProduct, purchase.productId);
      bump(byPlatform, purchase.platform);
    },
    result() {
      return { total, byProduct, byPlatform };
    },
  };
}

/**
 * What each windowed metric counts: which timestamp places a record in the
 * window, and which records qualify at all. Shared by the route's fallback and
 * the stores that aggregate in process, so the two cannot disagree.
 */
export interface RangeMetricSpec<T> {
  anchor: (record: T) => string;
  include?: (record: T) => boolean;
}

/** `/metrics/started`: every subscription, by `purchasedAt`, whatever its status now. */
export const SUBSCRIPTIONS_STARTED: RangeMetricSpec<SubscriptionInfo> = {
  anchor: (sub) => sub.purchasedAt,
};

/** `/metrics/expired`: currently expired or canceled subscriptions, by `expiresAt`. */
export const SUBSCRIPTIONS_EXPIRED: RangeMetricSpec<SubscriptionInfo> = {
  anchor: (sub) => sub.expiresAt,
  include: isEndedSubscription,
};

/** `/metrics/purchases/started`: non-consumable purchases, by `purchasedAt`. */
export const PURCHASES_STARTED: RangeMetricSpec<PurchaseInfo> = {
  anchor: (purchase) => purchase.purchasedAt,
  include: isNonConsumable,
};

/** Combine a store-contract window with a metric spec into reducer options. */
export function rangeOptions<T>(
  query: MetricsRangeQuery,
  spec: RangeMetricSpec<T>,
): RangeAggregateOptions<T> {
  return {
    fromMs: query.from.getTime(),
    toMs: query.to.getTime(),
    groupBy: query.groupBy,
    anchor: spec.anchor,
    ...(spec.include ? { include: spec.include } : {}),
  };
}

/**
 * Assemble the wire response from the two halves.
 *
 * `byProduct` stays subscriptions-only and `byProductPurchases`
 * non-consumables-only, so a dashboard can show "subscription mix" and "lifetime
 * mix" as separate panels. `byPlatform` deliberately spans both — it answers
 * "where are my paying users", which is not a per-kind question.
 */
export function composeActiveResponse(
  subs: ActiveSubscriptionAggregate,
  purchases: NonConsumablePurchaseAggregate,
): MetricsActiveResponse {
  const byPlatform: Record<string, number> = { ...subs.byPlatform };
  for (const [platform, count] of Object.entries(purchases.byPlatform)) {
    byPlatform[platform] = (byPlatform[platform] ?? 0) + count;
  }

  return {
    total: subs.active + purchases.total,
    activeSubscriptions: subs.active,
    gracePeriodSubscriptions: subs.gracePeriod,
    nonConsumablePurchases: purchases.total,
    byProduct: subs.byProduct,
    byProductPurchases: purchases.byProduct,
    byPlatform,
  };
}
