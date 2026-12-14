import type { GoogleJob, GoogleOutbox } from '../services/acknowledgement.js';
import type { PurchaseWrite } from '../store.js';
import type { SubscriptionInfo, PurchaseInfo } from '@onesub/shared';
import { ENTITLED_SUBSCRIPTION_STATUSES, PURCHASE_TYPE, SUBSCRIPTION_STATUS } from '@onesub/shared';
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
// Shared with the in-memory reduction so both paths agree on UTC day boundaries.
import { emptyDailyBuckets } from '../metrics-aggregate.js';
import { purchaseConflict, StoreBusyError } from '../store.js';
import { GOOGLE_JOBS_SCHEMA_SQL, SUBSCRIPTIONS_SCHEMA_SQL, PURCHASES_SCHEMA_SQL } from './schema.js';
import { log } from '../logger.js';

/**
 * Upsert for `PostgresSubscriptionStore.save`. The WHERE refuses to roll a row
 * back to an older snapshot (lifecycle.ts) inside the statement itself, so
 * concurrent deliveries cannot both pass a check and race.
 */
const saveSubscriptionSql = (pool: PostgresPool) => `INSERT INTO ${pool.schema}onesub_subscriptions
         (original_transaction_id, user_id, product_id, platform, status,
          expires_at, purchased_at, will_renew, linked_purchase_token,
          auto_resume_time, state_as_of, grace_period_expires_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
       ON CONFLICT (${pool.tenantId ? 'app_id, ' : ''}original_transaction_id) DO UPDATE SET
         user_id    = EXCLUDED.user_id,
         product_id = EXCLUDED.product_id,
         platform   = EXCLUDED.platform,
         status     = EXCLUDED.status,
         expires_at = EXCLUDED.expires_at,
         purchased_at = EXCLUDED.purchased_at,
         will_renew = EXCLUDED.will_renew,
         linked_purchase_token = EXCLUDED.linked_purchase_token,
         auto_resume_time = EXCLUDED.auto_resume_time,
         state_as_of = EXCLUDED.state_as_of,
         grace_period_expires_at = EXCLUDED.grace_period_expires_at,
         updated_at = NOW()
       WHERE onesub_subscriptions.state_as_of IS NULL
          OR EXCLUDED.state_as_of IS NULL
          OR EXCLUDED.state_as_of >= onesub_subscriptions.state_as_of`;

/** The 0.27 upsert, for a table that does not have the 0.28 columns yet. */
const SAVE_SUBSCRIPTION_SQL_LEGACY = `INSERT INTO onesub_subscriptions
         (original_transaction_id, user_id, product_id, platform, status,
          expires_at, purchased_at, will_renew, linked_purchase_token,
          auto_resume_time, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
       ON CONFLICT (original_transaction_id) DO UPDATE SET
         user_id    = EXCLUDED.user_id,
         product_id = EXCLUDED.product_id,
         platform   = EXCLUDED.platform,
         status     = EXCLUDED.status,
         expires_at = EXCLUDED.expires_at,
         purchased_at = EXCLUDED.purchased_at,
         will_renew = EXCLUDED.will_renew,
         linked_purchase_token = EXCLUDED.linked_purchase_token,
         auto_resume_time = EXCLUDED.auto_resume_time,
         updated_at = NOW()`;

/**
 * The partial unique index on `(user_id, product_id) WHERE type =
 * 'non_consumable'` firing. Rethrown as the typed conflict every store uses, so
 * a route answers 409 instead of passing a raw `23505` through as a 500.
 */
function asNonConsumableConflict(err: unknown): unknown {
  const e = err as { code?: unknown; constraint?: unknown } | null;
  return e?.code === '23505' && e.constraint === 'idx_onesub_purchases_non_consumable'
    ? purchaseConflict('NON_CONSUMABLE_ALREADY_OWNED')
    : err;
}

/** Shared pool construction for both Postgres stores. */
async function createPgPool(connectionString: string, limits: PostgresPoolOptions): Promise<import('pg').Pool> {
  // Dynamic import so that `pg` is an optional peer dependency —
  // consumers who only use InMemorySubscriptionStore pay no cost.
  const pg = await import('pg').catch(() => {
    throw new Error(`[onesub] PostgresPool requires the \`pg\` package. Run: npm install pg`);
  });
  const Pool = pg.default?.Pool ?? (pg as unknown as { Pool: typeof import('pg').Pool }).Pool;
  const pool = new Pool({
    connectionString, max: limits.max, connectionTimeoutMillis: limits.connectionTimeoutMillis,
    ...(limits.statementTimeoutMillis ? { statement_timeout: limits.statementTimeoutMillis } : {}),
  });
  // node-postgres emits 'error' on the Pool when an idle client's backend
  // connection dies (e.g. DB failover / restart). Without a listener that's
  // an unhandled EventEmitter 'error' — it crashes the process. Log it and
  // let the pool replace the client.
  pool.on('error', (err) => {
    log.error('[onesub] Postgres pool error (idle client)', { err });
  });
  return pool;
}

export interface PostgresPoolOptions {
  /** Per process, shared across both stores when the pool is injected. */
  max?: number;
  /** Reject new work before it joins a full pg wait queue. */
  maxWaiting?: number;
  connectionTimeoutMillis?: number;
  /** Optional server-side limit. Leave unset for proxies that reject startup parameters. */
  statementTimeoutMillis?: number;
}

type Pool = import('pg').Pool;

/** One owner closes an injected pool after both stores have drained. */
export class PostgresPool {
  private opening: Promise<Pool> | undefined;
  private readonly limits: PostgresPoolOptions & { maxWaiting: number };

  private readonly verified = new WeakSet<import('pg').PoolClient>();
  private readonly statements = new Map<string, string>();

  constructor(private readonly url: string, options: PostgresPoolOptions = {}, readonly tenantId?: string) {
    if (tenantId !== undefined && !/^[a-z][a-z0-9_]{0,47}$/.test(tenantId)) throw new Error('Invalid tenant id');
    this.limits = { max: 4, maxWaiting: 128, connectionTimeoutMillis: 5000, ...options };
    for (const [field, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
        throw new RangeError('Invalid PostgreSQL pool option: ' + field);
      }
    }
  }

  async query<T extends object = Record<string, unknown>>(
    sql: string, values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }> {
    const pool = await (this.opening ??= createPgPool(this.url, this.limits));
    // pg queues even immediately available clients until nextTick. Reserve
    // those idle slots before counting requests that actually have to wait.
    if (pool.waitingCount - pool.idleCount >= this.limits.maxWaiting) {
      throw new StoreBusyError('PostgreSQL queue full');
    }
    if (!this.tenantId) return pool.query<T>(sql, values);
    // A separate login per tenant pins identity for the connection lifetime.
    // Never return a misconfigured connection to the pool.
    const client = await pool.connect();
    try {
      if (!this.verified.has(client)) {
        const check = await client.query(
          `SELECT current_user::text = $1 AND session_user = current_user
            AND row_security_active('onesub_mt.onesub_subscriptions')
            AND row_security_active('onesub_mt.onesub_purchases')
            AND row_security_active('onesub_mt.onesub_google_jobs') AS safe`,
          ['onesub_app_' + this.tenantId],
        );
        if (!check.rows[0]?.safe) throw new Error('Tenant login or RLS mismatch');
        this.verified.add(client);
      }
      // Reuse plans for fixed store statements. Bound the number of names
      // even when a host uses this pool for ad-hoc parameterized queries.
      if (values?.length) {
        let name = this.statements.get(sql);
        if (!name && this.statements.size < 64) {
          name = 'onesub_' + this.statements.size;
          this.statements.set(sql, name);
        }
        if (name) return await client.query<T>({ name, text: sql, values });
      }
      return await client.query<T>(sql, values);
    } finally {
      client.release(!this.verified.has(client));
    }
  }

  get schema(): string { return this.tenantId ? 'onesub_mt.' : ''; }

  async close(): Promise<void> {
    const opening = this.opening;
    this.opening = undefined;
    if (opening) await (await opening).end();
  }
}

abstract class PostgresStore {
  protected readonly pool: PostgresPool;
  private readonly ownsPool: boolean;
  readonly googleOutbox: GoogleOutbox;

  constructor(source: string | PostgresPool) {
    this.ownsPool = typeof source === 'string';
    this.pool = typeof source === 'string' ? new PostgresPool(source) : source;
    this.googleOutbox = postgresOutbox(this.pool);
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.close();
  }
}

// Replicas can race on any CREATE TABLE, even with IF NOT EXISTS. Keep
// the existing lock key for rolling upgrades and run all DDL in one
// simple query so the transaction lock spans both tables.
function initSchemaSql(schema: string): string {
  return "SELECT pg_advisory_xact_lock(hashtext('onesub_google_jobs')); " +
    schema + '\n' + GOOGLE_JOBS_SCHEMA_SQL;
}

// Only a row actually written by the statement produces a job. Either
// both changes commit or neither does, even if the outbox DDL is missing.
function withJob(pool: PostgresPool, sql: string, values: unknown[], job?: GoogleJob): [string, unknown[]] {
  if (!job) return [sql, values];
  return [
    'WITH saved AS (' + sql + ') INSERT INTO ' + pool.schema + 'onesub_google_jobs (payload) SELECT $' +
      (values.length + 1) + '::jsonb FROM saved RETURNING id',
    [...values, job],
  ];
}

function postgresOutbox(pool: PostgresPool): GoogleOutbox {
  return {
    async lease() {
      const { rows } = await pool.query<{ id: string; payload: GoogleJob }>(
        `UPDATE ${pool.schema}onesub_google_jobs SET available_at = NOW() + INTERVAL '2 minutes'
         WHERE id = (SELECT id FROM ${pool.schema}onesub_google_jobs WHERE available_at <= NOW()
                     ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id, payload`,
      );
      return rows[0];
    },
    async complete(id) {
      await pool.query(`DELETE FROM ${pool.schema}onesub_google_jobs WHERE id = $1`, [id]);
    },
  };
}

// Combine reads that arrive in one event-loop turn. No values survive the
// query, so a later receipt or webhook never reads a cached entitlement.
function subscriptionReader(
  pool: PostgresPool,
  column: 'user_id' | 'original_transaction_id',
  statusOnly = false,
) {
  type Read = { id: string; resolve: (rows: SubscriptionInfo[]) => void; reject: (err: unknown) => void };
  let pending: Read[] = [];
  let inFlight = 0;

  async function flush(batch: Read[]) {
    if (pending === batch) pending = [];
    inFlight++;
    try {
      const ids = [...new Set(batch.map(r => r.id))];
      // Equality lets singleton reads use the (user_id, updated_at DESC)
      // index. Sorting on time alone preserves order in every ID group.
      const filter = column + (ids.length === 1 ? ' = $1' : ' = ANY($1::text[])');
      let sql = `SELECT * FROM ${pool.schema}onesub_subscriptions WHERE ` + filter;
      if (column === 'user_id') sql += ' ORDER BY updated_at DESC';
      const { rows } = await pool.query<DbRow>(sql, [ids.length === 1 ? ids[0] : ids]);
      const byId = new Map<string, DbRow[]>();
      for (const row of rows) {
        const key = row[column];
        const group = byId.get(key);
        // The newest row is always the fallback. For status, skip converting
        // older ineligible rows unless they suppress a replaced transaction.
        if (!group) byId.set(key, [row]);
        else if (!statusOnly || row.linked_purchase_token ||
          ENTITLED_SUBSCRIPTION_STATUSES.includes(row.status as SubscriptionInfo['status'])) {
          group.push(row);
        }
      }
      const decoded = ids.length < batch.length ? new Map<string, SubscriptionInfo[]>() : undefined;
      for (const read of batch) {
        // Each caller owns its response, including concurrent reads of the same id.
        try {
          const previous = decoded?.get(read.id);
          if (previous) {
            read.resolve(previous.map(row => ({ ...row })));
          } else {
            const records = (byId.get(read.id) ?? []).map(rowToSubscriptionInfo);
            decoded?.set(read.id, records);
            read.resolve(records);
          }
        } catch (err) {
          read.reject(err);
        }
      }
    } catch (err) {
      for (const read of batch) read.reject(err);
    } finally {
      inFlight--;
    }
  }

  return (id: string) => new Promise<SubscriptionInfo[]>((resolve, reject) => {
    // A NUL cannot be sent as Postgres text. Keep it out of other users' reads.
    if (id.includes('\0')) return reject(new Error('Invalid PostgreSQL text'));
    const batch = pending;
    batch.push({ id, resolve, reject });
    if (batch.length === 1) {
      // Only overlapping status batches get a short coalescing window.
      // Never wait for a previous SQL request to complete or reuse its rows.
      if (statusOnly && inFlight) setTimeout(() => void flush(batch), 1);
      else setImmediate(() => void flush(batch));
    }
    if (batch.length >= 64) pending = [];
  });
}

type StatusWrite = {
  id: string;
  status: SubscriptionInfo['status'];
  at: string;
  resolve: (updated: boolean) => void;
  reject: (error: unknown) => void;
};

/** One batch belongs to a single store and database login. */
function statusWriter(pool: PostgresPool) {
  let pending = new Map<string, StatusWrite>();
  let inFlight = 0;
  const table = pool.schema + 'onesub_subscriptions';
  async function flush(batch: Map<string, StatusWrite>) {
    if (pending === batch) pending = new Map();
    const writes = [...batch.values()];
    inFlight++;
    try {
      if (writes.length === 1) {
        const write = writes[0]!;
        const result = await pool.query(
          "UPDATE " + table + " SET status = $2, state_as_of = $3, updated_at = NOW() " +
          "WHERE original_transaction_id = $1 AND platform = 'google' " +
          "AND (state_as_of IS NULL OR state_as_of <= $3)",
          [write.id, write.status, write.at],
        );
        write.resolve(result.rowCount === 1);
        return;
      }
      // Lock overlapping batches in the same order across processes. Only
      // update notification-owned fields. Each caller still gets its own
      // stale/absent result and can take the normal reconciliation path.
      const { rows } = await pool.query<{ original_transaction_id: string }>(
        `WITH locked AS (
          SELECT s.original_transaction_id, v.status, v.at
          FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS v(id, status, at)
          JOIN ${table} s ON s.original_transaction_id = v.id
          WHERE s.platform = 'google' AND (s.state_as_of IS NULL OR s.state_as_of <= v.at)
          ORDER BY s.original_transaction_id FOR UPDATE OF s
        )
        UPDATE ${table} AS target SET status = locked.status, state_as_of = locked.at, updated_at = NOW()
        FROM locked WHERE target.original_transaction_id = locked.original_transaction_id
        RETURNING target.original_transaction_id`,
        [writes.map(w => w.id), writes.map(w => w.status), writes.map(w => w.at)],
      );
      const updated = new Set(rows.map(row => row.original_transaction_id));
      for (const w of writes) w.resolve(updated.has(w.id));
    } catch (error) {
      for (const w of writes) w.reject(error);
    } finally {
      inFlight--;
    }
  }
  return (id: string, status: SubscriptionInfo['status'], at: string) =>
    new Promise<boolean>((resolve, reject) => {
      if (id.includes('\0') || status.includes('\0') || !Number.isFinite(Date.parse(at))) {
        return reject(new Error('Invalid PostgreSQL status update'));
      }
      // UPDATE FROM must never have two source rows for the same target.
      if (pending.has(id)) pending = new Map();
      const batch = pending;
      batch.set(id, { id, status, at, resolve, reject });
      if (batch.size === 1) {
        if (inFlight) setTimeout(() => void flush(batch), 1);
        else setImmediate(() => void flush(batch));
      }
      if (batch.size >= 32) pending = new Map();
    });
}

/**
 * PostgreSQL-backed subscription store.
 *
 * Uses raw `pg` (node-postgres) to avoid Prisma / ORM dependencies.
 * The `pg` package must be installed separately:
 *
 *   npm install pg
 *   npm install -D @types/pg
 *
 * Usage:
 *   const store = new PostgresSubscriptionStore(process.env.DATABASE_URL!);
 *   await store.initSchema();
 *   app.use(createOneSubMiddleware({ ...config, store }));
 */
export class PostgresSubscriptionStore extends PostgresStore implements SubscriptionStore {
  /** When a save last found the 0.28 columns missing; undefined once they exist. */
  private columnsMissingSince: number | undefined;

  /**
   * Creates the `onesub_subscriptions` table and indexes if they do not
   * already exist. Call this once during application startup.
   */
  async initSchema(): Promise<void> {
    const pool = this.pool;
    // DDL mirrored in packages/server/sql/schema.sql — kept in sync by
    // schema parity test. Edit both (or only the .sql file and regenerate).
    if (pool.tenantId) { await pool.query('SELECT 1'); return; }
    await pool.query(initSchemaSql(SUBSCRIPTIONS_SCHEMA_SQL));
    this.columnsMissingSince = undefined; // the DDL adds them
  }

  /**
   * Upserts the given subscription.
   * If a row with the same `original_transaction_id` already exists it is
   * updated in place; otherwise a new row is inserted.
   */
  async save(sub: SubscriptionInfo, job?: GoogleJob): Promise<void> {
    const pool = this.pool;
    const base = [
      sub.originalTransactionId,
      sub.userId,
      sub.productId,
      sub.platform,
      sub.status,
      sub.expiresAt,
      sub.purchasedAt,
      sub.willRenew,
      sub.linkedPurchaseToken ?? null,
      sub.autoResumeTime ?? null,
    ];
    // While the 0.28 columns are known to be missing, write as 0.27 did, and
    // look again once a minute rather than failing a query on every save.
    if (this.columnsMissingSince !== undefined && Date.now() - this.columnsMissingSince < 60_000) {
      await pool.query(...withJob(pool, SAVE_SUBSCRIPTION_SQL_LEGACY + ' RETURNING 1', base, job));
      return;
    }
    try {
      await pool.query(...withJob(pool,
        saveSubscriptionSql(pool) + ' RETURNING 1',
        [...base, sub.stateAsOf ?? null, sub.gracePeriodExpiresAt ?? null],
        job,
      ));
      this.columnsMissingSince = undefined;
    } catch (err) {
      // 42703 undefined_column: the 0.28 columns are not there yet — a host
      // that runs initSchema() without awaiting it, or applies sql/schema.sql by
      // hand and has not yet. Write as 0.27 did rather than failing every save.
      if (pool.tenantId || (err as { code?: unknown }).code !== '42703') throw err;
      if (this.columnsMissingSince === undefined) {
        log.error('[onesub/postgres] 0.28 columns missing — run initSchema(); saving as 0.27 until then');
      }
      this.columnsMissingSince = Date.now();
      await pool.query(...withJob(pool, SAVE_SUBSCRIPTION_SQL_LEGACY + ' RETURNING 1', base, job));
    }
  }

  /**
   * Returns the most recently updated subscription for the given user, or
   * `null` if no record exists.
   *
   * "Most recent" is determined by `updated_at DESC` so that the latest
   * status change is always returned when a user has multiple subscriptions.
   */
  async getByUserId(userId: string): Promise<SubscriptionInfo | null> {
    const pool = this.pool;
    const result = await pool.query<DbRow>(
      `SELECT *
         FROM ${pool.schema}onesub_subscriptions
        WHERE user_id = $1
        ORDER BY updated_at DESC
        LIMIT 1`,
      [userId]
    );
    return result.rows.length > 0 ? rowToSubscriptionInfo(result.rows[0]) : null;
  }

  /**
   * Returns every subscription record for the user (across all productIds),
   * ordered most-recent-first. Used by entitlement evaluation, which needs to
   * see all of a user's active subscriptions to decide whether any of them
   * grants the requested entitlement.
   */
  async getAllByUserId(userId: string): Promise<SubscriptionInfo[]> {
    return this.readUser(userId);
  }

  readonly getStatusCandidates = subscriptionReader(this.pool, 'user_id', true);
  private readonly writeStatus = statusWriter(this.pool);

  async tryUpdateGoogleStatus(txId: string, status: SubscriptionInfo['status'], at: string): Promise<boolean> {
    if (this.columnsMissingSince !== undefined) return false;
    try {
      return await this.writeStatus(txId, status, at);
    } catch (error) {
      if ((error as { code?: string }).code === '42703') return false;
      throw error;
    }
  }

  private readonly readUser = subscriptionReader(this.pool, 'user_id');
  private readonly readTransaction = subscriptionReader(this.pool, 'original_transaction_id');

  /**
   * Returns the subscription identified by `originalTransactionId` (the
   * table primary key), or `null` if it does not exist.
   */
  async getByTransactionId(txId: string): Promise<SubscriptionInfo | null> {
    return (await this.readTransaction(txId))[0] ?? null;
  }

  async listAll(): Promise<SubscriptionInfo[]> {
    const pool = this.pool;
    const result = await pool.query<DbRow>(`SELECT * FROM ${pool.schema}onesub_subscriptions`);
    return result.rows.map(rowToSubscriptionInfo);
  }

  async listFiltered(opts: ListFilteredOptions): Promise<ListFilteredResult> {
    const pool = this.pool;
    const limit = opts.limit ?? 50;
    const offset = opts.offset ?? 0;

    // Build the WHERE clause incrementally. Each non-undefined filter adds an
    // AND condition with a parameterised value (no SQL injection surface).
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.userId) {
      params.push(opts.userId);
      conditions.push(`user_id = $${params.length}`);
    }
    if (opts.status) {
      params.push(opts.status);
      conditions.push(`status = $${params.length}`);
    }
    if (opts.productId) {
      params.push(opts.productId);
      conditions.push(`product_id = $${params.length}`);
    }
    if (opts.platform) {
      params.push(opts.platform);
      conditions.push(`platform = $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    // Run the count + page in parallel — both queries hit the same WHERE clause
    // so they share the index plan, and we save a round-trip.
    const [countResult, pageResult] = await Promise.all([
      pool.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM ${pool.schema}onesub_subscriptions ${where}`,
        params,
      ),
      pool.query<DbRow>(
        `SELECT * FROM ${pool.schema}onesub_subscriptions ${where}
           ORDER BY updated_at DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      ),
    ]);

    return {
      items: pageResult.rows.map(rowToSubscriptionInfo),
      total: parseInt(countResult.rows[0]?.total ?? '0', 10),
      limit,
      offset,
    };
  }

  /**
   * Counts of subscriptions currently granting entitlement.
   *
   * One `GROUP BY` instead of reading every row into the process. Grouping by
   * status as well as product/platform is what lets the grace-period subset come
   * out of the same query.
   */
  async aggregateActive(now: Date): Promise<ActiveSubscriptionAggregate> {
    const pool = this.pool;
    const result = await pool.query<{ product_id: string; platform: string; status: string; n: string }>(
      `SELECT product_id, platform, status, COUNT(*)::text AS n
         FROM ${pool.schema}onesub_subscriptions
        WHERE status = ANY($1::text[])
          AND GREATEST(expires_at, COALESCE(grace_period_expires_at, expires_at)) > $2
        GROUP BY product_id, platform, status`,
      // SQL form of isSubscriptionEntitled — tested against the in-memory reduction.
      [ENTITLED_SUBSCRIPTION_STATUSES, now],
    );

    const byProduct: Record<string, number> = {};
    const byPlatform: Record<string, number> = {};
    let active = 0;
    let gracePeriod = 0;
    for (const row of result.rows) {
      const n = parseInt(row.n, 10);
      active += n;
      if (row.status === SUBSCRIPTION_STATUS.GRACE_PERIOD) gracePeriod += n;
      byProduct[row.product_id] = (byProduct[row.product_id] ?? 0) + n;
      byPlatform[row.platform] = (byPlatform[row.platform] ?? 0) + n;
    }
    return { active, gracePeriod, byProduct, byPlatform };
  }

  /** Cohort-start counts: subscriptions whose `purchased_at` is in the window. */
  async aggregateStarted(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    const pool = this.pool;
    return aggregateViaSql(pool, 'onesub_subscriptions', 'purchased_at', query);
  }

  /**
   * Subscriptions that have ended AND whose `expires_at` is in the window. A
   * still-active record does not count even if its expiry lands inside it — see
   * `isEndedSubscription`, which this mirrors.
   */
  async aggregateExpired(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    const pool = this.pool;
    return aggregateViaSql(pool, 'onesub_subscriptions', 'expires_at', query, {
      column: 'status',
      values: [SUBSCRIPTION_STATUS.EXPIRED, SUBSCRIPTION_STATUS.CANCELED],
    });
  }

}

/**
 * PostgreSQL-backed purchase store for consumables and non-consumables.
 *
 * Uses raw `pg` (node-postgres). The `pg` package must be installed separately:
 *
 *   npm install pg
 *   npm install -D @types/pg
 *
 * Usage:
 *   const store = new PostgresPurchaseStore(process.env.DATABASE_URL!);
 *   await store.initSchema();
 *   app.use(createOneSubMiddleware({ ...config, purchaseStore: store }));
 */
export class PostgresPurchaseStore extends PostgresStore implements PurchaseStore {
  /**
   * Creates the `onesub_purchases` table and indexes if they do not already exist.
   * Call this once during application startup.
   */
  async initSchema(): Promise<void> {
    const pool = this.pool;
    // DDL mirrored in packages/server/sql/schema.sql — kept in sync by
    // schema parity test.
    if (pool.tenantId) { await pool.query('SELECT 1'); return; }
    await pool.query(initSchemaSql(PURCHASES_SCHEMA_SQL));
  }

  async savePurchase(purchase: PurchaseInfo, options?: PurchaseWrite): Promise<void> {
    const pool = this.pool;
    // transactionId is PRIMARY KEY. If the same transactionId already belongs
    // to a different userId we refuse the save — the second call is either a
    // fraudulent receipt-reuse attempt or a legitimate device migration that
    // should go through an explicit admin transfer instead. Returning silently
    // for a different owner (a blanket ON CONFLICT DO NOTHING) would leave the
    // server reporting valid:true while the DB has no row for the current
    // user, which lets the caller keep re-"buying" forever.
    //
    // INSERT ... ON CONFLICT (transaction_id) DO NOTHING claims the row
    // atomically: under two concurrent saves of the same transactionId only
    // one INSERT wins, and the loser gets zero rows back instead of a raw
    // PK-violation error (which used to surface as a 500).
    // ON CONFLICT names only the PK, so the non-consumable index still raises.
    const inserted = await pool.query(...withJob(pool,
      `INSERT INTO ${pool.schema}onesub_purchases
         (transaction_id, user_id, product_id, platform, type, quantity, purchased_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (${pool.tenantId ? 'app_id, ' : ''}transaction_id) DO NOTHING
       RETURNING transaction_id`,
      [
        purchase.transactionId,
        purchase.userId,
        purchase.productId,
        purchase.platform,
        purchase.type,
        purchase.quantity,
        purchase.purchasedAt,
      ],
      options?.job,
    )).catch((err: unknown) => {
      throw asNonConsumableConflict(err);
    });
    if (inserted.rows.length > 0) return; // fresh row inserted — we own it

    // Row already existed — enforce ownership.
    const existing = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM ${pool.schema}onesub_purchases WHERE transaction_id = $1`,
      [purchase.transactionId],
    );
    const owner = existing.rows[0]?.user_id;
    if (owner !== undefined && owner !== purchase.userId) {
      throw purchaseConflict('TRANSACTION_BELONGS_TO_OTHER_USER');
    }
    options?.onDuplicate?.();
    // same user — idempotent no-op (owner === undefined means the row was
    // deleted between the INSERT and the SELECT; treat as no-op as well)
  }

  async getPurchasesByUserId(userId: string): Promise<PurchaseInfo[]> {
    const pool = this.pool;
    const result = await pool.query<PurchaseDbRow>(
      `SELECT *
         FROM ${pool.schema}onesub_purchases
        WHERE user_id = $1
        ORDER BY purchased_at DESC`,
      [userId]
    );
    return result.rows.map(rowToPurchaseInfo);
  }

  /**
   * Purchases for one user + product, most-recent-first.
   *
   * Same shape and ordering as `getPurchasesByUserId`, with `product_id` pushed
   * into the WHERE clause instead of filtered in process. Non-consumables also
   * have a partial unique index on `(user_id, product_id)`, so the ownership
   * check this backs is a single index lookup rather than a full read of the
   * user's purchase history.
   */
  async getPurchasesForProduct(userId: string, productId: string): Promise<PurchaseInfo[]> {
    const pool = this.pool;
    const result = await pool.query<PurchaseDbRow>(
      `SELECT *
         FROM ${pool.schema}onesub_purchases
        WHERE user_id = $1 AND product_id = $2
        ORDER BY purchased_at DESC`,
      [userId, productId]
    );
    return result.rows.map(rowToPurchaseInfo);
  }

  async getPurchaseByTransactionId(txId: string): Promise<PurchaseInfo | null> {
    const pool = this.pool;
    const result = await pool.query<PurchaseDbRow>(
      `SELECT *
         FROM ${pool.schema}onesub_purchases
        WHERE transaction_id = $1`,
      [txId]
    );
    return result.rows.length > 0 ? rowToPurchaseInfo(result.rows[0]) : null;
  }

  async hasPurchased(userId: string, productId: string): Promise<boolean> {
    const pool = this.pool;
    const result = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM ${pool.schema}onesub_purchases
          WHERE user_id = $1 AND product_id = $2
       ) AS exists`,
      [userId, productId]
    );
    return result.rows[0]?.exists === true;
  }

  async reassignPurchase(transactionId: string, newUserId: string): Promise<boolean> {
    const pool = this.pool;
    const result = await pool.query(
      `UPDATE ${pool.schema}onesub_purchases SET user_id = $2 WHERE transaction_id = $1`,
      [transactionId, newUserId],
    ).catch((err: unknown) => {
      throw asNonConsumableConflict(err);
    });
    return (result.rowCount ?? 0) > 0;
  }

  async deletePurchases(userId: string, productId: string): Promise<number> {
    const pool = this.pool;
    const result = await pool.query(
      `DELETE FROM ${pool.schema}onesub_purchases WHERE user_id = $1 AND product_id = $2`,
      [userId, productId]
    );
    return result.rowCount ?? 0;
  }

  async deletePurchaseByTransactionId(transactionId: string): Promise<boolean> {
    const pool = this.pool;
    const result = await pool.query(
      `DELETE FROM ${pool.schema}onesub_purchases WHERE transaction_id = $1`,
      [transactionId]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listAll(): Promise<PurchaseInfo[]> {
    const pool = this.pool;
    const result = await pool.query<PurchaseDbRow>(`SELECT * FROM ${pool.schema}onesub_purchases`);
    return result.rows.map(rowToPurchaseInfo);
  }

  /** Counts of non-consumable purchases. Consumables are excluded. */
  async aggregateNonConsumable(): Promise<NonConsumablePurchaseAggregate> {
    const pool = this.pool;
    const result = await pool.query<{ product_id: string; platform: string; n: string }>(
      `SELECT product_id, platform, COUNT(*)::text AS n
         FROM ${pool.schema}onesub_purchases
        WHERE type = $1
        GROUP BY product_id, platform`,
      [PURCHASE_TYPE.NON_CONSUMABLE],
    );

    const byProduct: Record<string, number> = {};
    const byPlatform: Record<string, number> = {};
    let total = 0;
    for (const row of result.rows) {
      const n = parseInt(row.n, 10);
      total += n;
      byProduct[row.product_id] = (byProduct[row.product_id] ?? 0) + n;
      byPlatform[row.platform] = (byPlatform[row.platform] ?? 0) + n;
    }
    return { total, byProduct, byPlatform };
  }

  /** Non-consumable purchases whose `purchased_at` is in the window. */
  async aggregateStarted(query: MetricsRangeQuery): Promise<MetricsRangeAggregate> {
    const pool = this.pool;
    return aggregateViaSql(pool, 'onesub_purchases', 'purchased_at', query, {
      column: 'type',
      values: [PURCHASE_TYPE.NON_CONSUMABLE],
    });
  }

}

// ---------------------------------------------------------------------------
// Metrics aggregation
// ---------------------------------------------------------------------------

/**
 * Windowed count aggregation, pushed into SQL.
 *
 * Replaces "read every row, reduce on the event loop" with one `GROUP BY` whose
 * result set is bounded by products × platforms (× days when bucketing), not by
 * row count.
 *
 * `table`, `anchorColumn`, and `filter.column` are literals chosen by the caller
 * — SQL cannot parameterise identifiers. Every *value* is parameterised.
 *
 * The output has to match `aggregateRange` in `metrics-aggregate.ts` exactly,
 * including zero-filled buckets across the whole window, because
 * `postgres-store.test.ts` runs both over the same data and compares.
 */
async function aggregateViaSql(
  pool: PostgresPool,
  table: string,
  anchorColumn: string,
  query: MetricsRangeQuery,
  filter?: { column: string; values: readonly string[] },
): Promise<MetricsRangeAggregate> {
  const params: unknown[] = [query.from, query.to];
  let filterClause = '';
  if (filter) {
    const placeholders = filter.values.map((_, i) => `$${params.length + i + 1}`).join(', ');
    filterClause = `AND ${filter.column} IN (${placeholders})`;
    params.push(...filter.values);
  }

  const bucketing = query.groupBy === 'day';
  // `date_trunc` truncates in the SESSION timezone, so the cast to UTC is
  // load-bearing: without it the same data buckets differently depending on the
  // server's timezone, and stops matching `utcDateKey`.
  const dayExpr = `to_char(date_trunc('day', ${anchorColumn} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;

  const result = await pool.query<{ product_id: string; platform: string; day?: string; n: string }>(
    `SELECT product_id, platform,${bucketing ? ` ${dayExpr} AS day,` : ''}
            COUNT(*)::text AS n
       FROM ${pool.schema}${table}
      WHERE ${anchorColumn} >= $1 AND ${anchorColumn} <= $2 ${filterClause}
      GROUP BY product_id, platform${bucketing ? ', day' : ''}`,
    params,
  );

  const byProduct: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  const perDay = new Map<string, number>();
  let total = 0;

  for (const row of result.rows) {
    const n = parseInt(row.n, 10);
    total += n;
    byProduct[row.product_id] = (byProduct[row.product_id] ?? 0) + n;
    byPlatform[row.platform] = (byPlatform[row.platform] ?? 0) + n;
    if (bucketing && row.day) perDay.set(row.day, (perDay.get(row.day) ?? 0) + n);
  }

  if (!bucketing) return { total, byProduct, byPlatform };

  // Zero-fill from the same helper the in-memory path uses, so the two agree on
  // where a window starts and ends rather than each deciding for itself.
  const buckets = emptyDailyBuckets(query.from.getTime(), query.to.getTime()).map((b) => ({
    date: b.date,
    count: perDay.get(b.date) ?? 0,
  }));
  return { total, byProduct, byPlatform, buckets };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

interface DbRow {
  original_transaction_id: string;
  user_id: string;
  product_id: string;
  platform: string;
  status: string;
  expires_at: Date;
  purchased_at: Date;
  will_renew: boolean;
  linked_purchase_token: string | null;
  auto_resume_time: Date | null;
  state_as_of: Date | null;
  grace_period_expires_at: Date | null;
}

function rowToSubscriptionInfo(row: DbRow): SubscriptionInfo {
  return {
    originalTransactionId: row.original_transaction_id,
    userId: row.user_id,
    productId: row.product_id,
    platform: row.platform as SubscriptionInfo['platform'],
    status: row.status as SubscriptionInfo['status'],
    expiresAt: row.expires_at.toISOString(),
    purchasedAt: row.purchased_at.toISOString(),
    willRenew: row.will_renew,
    linkedPurchaseToken: row.linked_purchase_token ?? undefined,
    autoResumeTime: row.auto_resume_time?.toISOString(),
    stateAsOf: row.state_as_of?.toISOString(),
    gracePeriodExpiresAt: row.grace_period_expires_at?.toISOString(),
  };
}

interface PurchaseDbRow {
  transaction_id: string;
  user_id: string;
  product_id: string;
  platform: string;
  type: string;
  quantity: number;
  purchased_at: Date;
}

function rowToPurchaseInfo(row: PurchaseDbRow): PurchaseInfo {
  return {
    transactionId: row.transaction_id,
    userId: row.user_id,
    productId: row.product_id,
    platform: row.platform as PurchaseInfo['platform'],
    type: row.type as PurchaseInfo['type'],
    quantity: row.quantity,
    purchasedAt: row.purchased_at.toISOString(),
  };
}
