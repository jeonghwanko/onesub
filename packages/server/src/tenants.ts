import { randomBytes } from 'node:crypto';
import express, { Router } from 'express';
import type { Redis } from 'ioredis';
import { ONESUB_ERROR_CODE, ROUTES, type OneSubAppConfig, type OneSubServerConfig, type TenantReversalConfig } from '@onesub/shared';
import { createOneSubMiddleware, type OneSubMiddlewareConfig } from './index.js';
import { InMemoryCacheAdapter } from './cache.js';
import { InMemoryWebhookEventStore } from './webhook-events.js';
import { RedisSubscriptionStore, RedisPurchaseStore, RedisWebhookEventStore } from './stores/redis.js';
import { PostgresPool, PostgresSubscriptionStore, PostgresPurchaseStore, type PostgresPoolOptions } from './stores/postgres.js';
import { BullMQWebhookQueue, type BullMQWebhookQueueOptions } from './webhook-queue.js';
import { GoogleAcknowledgements } from './services/acknowledgement.js';
import { secretsEqual } from './routes/secret-compare.js';
import { sendError, oneSubErrorHandler } from './errors.js';
import { tenantContext, type TenantContext } from './tenant-context.js';
import { peekAppleBundleId } from './apps.js';

export interface TenantApp extends OneSubAppConfig, TenantReversalConfig {
  apiKey: string;
  adminSecret: string;
  entitlements?: OneSubServerConfig['entitlements'];
  refundPolicy?: OneSubServerConfig['refundPolicy'];
  storage: { kind: 'memory' } | { kind: 'redis' } |
    { kind: 'postgres'; url: string; pool?: PostgresPoolOptions };
}

export interface TenantOptions {
  apps: readonly TenantApp[];
  globalAdminSecret?: string;
  redis?: Redis;
  queue?: Omit<BullMQWebhookQueueOptions, 'queueName'>;
  logger?: OneSubServerConfig['logger'];
}

export function generateTenantKey(): string {
  return randomBytes(32).toString('base64url');
}

function validate(options: TenantOptions): void {
  if (!options.apps.length) throw new Error('At least one tenant is required');
  const keys = new Set<string>();
  const aliases = new Set<string>();
  const publishers = new Set<string>();
  function reserve(key: string) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(key) || keys.has(key)) {
      throw new Error('Use unique tenant keys from generateTenantKey()');
    }
    keys.add(key);
  }
  if (options.globalAdminSecret !== undefined) reserve(options.globalAdminSecret);
  for (const { id, apiKey, adminSecret, apple, google, storage } of options.apps) {
    reserve(apiKey);
    reserve(adminSecret);
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(id) || (!apple && !google)) {
      throw new Error('Invalid tenant');
    }
    for (const alias of new Set([id, apple?.bundleId, google?.packageName])) {
      if (alias === undefined) continue;
      if (!alias || aliases.has(alias)) throw new Error('Ambiguous tenant identity');
      aliases.add(alias);
    }
    if (google && (!google.packageName || (!google.mockMode &&
        (!google.pushAudience || !google.pushServiceAccountEmail)))) {
      throw new Error('Tenant Google configuration requires a package and authenticated push identity');
    }
    if (google?.pushAudience) {
      const identity = JSON.stringify([google.pushAudience, google.pushServiceAccountEmail]);
      if (publishers.has(identity)) throw new Error('Ambiguous Google push identity');
      publishers.add(identity);
    }
    if (storage.kind === 'postgres' && !storage.url) throw new Error('Missing tenant database URL');
    if (storage.kind === 'redis' && !options.redis) throw new Error('Missing tenant Redis client');
    if (storage.kind !== 'redis' && storage.kind !== 'postgres' &&
        (storage.kind !== 'memory' || process.env['NODE_ENV'] === 'production')) {
      throw new Error('A durable tenant store is required');
    }
  }
}

/** Mount once on a dedicated prefix. The next path segment is the tenant ID. */
export async function createTenantMiddleware(options: TenantOptions) {
  validate(options);
  const router = Router({ caseSensitive: true });
  const workers: Array<{ close(): Promise<void> }> = [];
  const pools: PostgresPool[] = [];
  const close = async () => {
    try {
      await Promise.all(workers.map(worker => worker.close()));
    } finally {
      await Promise.all(pools.map(pool => pool.close()));
    }
  };
  try {
    for (const app of options.apps) {
      const { id, apiKey, storage } = app;
      const apple = app.apple && { ...app.apple };
      const google = app.google && { ...app.google };
      const prefix = 'tenant:' + id + ':';
      const context: TenantContext = {
        id, cache: new InMemoryCacheAdapter(), overrides: new Map(),
        globalAdminSecret: options.globalAdminSecret,
      };
      const config: OneSubMiddlewareConfig & TenantReversalConfig = {
        onPurchaseReversal: app.onPurchaseReversal,
        defaultAppId: id, apple, google, adminSecret: app.adminSecret,
        refundPolicy: app.refundPolicy, entitlements: app.entitlements, logger: options.logger,
        webhookEventStore: options.redis
          ? new RedisWebhookEventStore(options.redis, undefined, prefix)
          : new InMemoryWebhookEventStore(),
      };
      if (storage.kind === 'postgres') {
        const pool = new PostgresPool(storage.url, storage.pool, id);
        pools.push(pool);
        await pool.query('SELECT 1');
        config.store = new PostgresSubscriptionStore(pool);
        config.purchaseStore = new PostgresPurchaseStore(pool);
      } else if (storage.kind === 'redis') {
        config.store = new RedisSubscriptionStore(options.redis!, prefix);
        config.purchaseStore = new RedisPurchaseStore(options.redis!, prefix);
      }
      if (storage.kind !== 'memory' && google && !google.mockMode) {
        config.googleAcknowledgements = new GoogleAcknowledgements();
        workers.push(config.googleAcknowledgements);
      }
      if (options.queue) {
        const queue = new BullMQWebhookQueue({ ...options.queue, queueName: 'onesub-tenant-' + id });
        config.webhookQueue = queue;
        workers.push(queue);
      }
      const inner = tenantContext.run(context, () => createOneSubMiddleware(config));
      const aliases = new Set([id, apple?.bundleId, google?.packageName]);
      router.use('/' + id, express.json({ limit: '50kb' }), (req, res, next) => {
        const webhook = req.method === 'POST' &&
          ((!!apple && req.path === ROUTES.WEBHOOK_APPLE) || (!!google && req.path === ROUTES.WEBHOOK_GOOGLE));
        const admin = /^\/onesub\/(?:purchase\/admin|admin|metrics)(?:\/|$)/.test(req.path);
        // Admin routers and provider webhooks perform their own authentication.
        // The offer endpoint additionally requires its existing signing secret.
        if (!admin && !webhook && !secretsEqual(req.get('x-onesub-api-key') ?? '', apiKey)) {
          return sendError(res, 401, ONESUB_ERROR_CODE.UNAUTHORIZED, 'Unauthorized');
        }
        if (req.path === ROUTES.WEBHOOK_APPLE && !apple) {
          return sendError(res, 403, ONESUB_ERROR_CODE.UNAUTHORIZED, 'Apple is disabled');
        }
        for (const hint of [req.body?.appId, req.query['appId'], req.get('x-onesub-app-id')]) {
          if (hint !== undefined && (typeof hint !== 'string' || !aliases.has(hint))) {
            return sendError(res, 403, ONESUB_ERROR_CODE.UNAUTHORIZED, 'Tenant mismatch');
          }
        }
        // Check a receipt hint before a cached non-consumable restore can
        // short-circuit provider validation. A hint never grants access.
        if (req.body?.platform === 'apple' && typeof req.body.receipt === 'string') {
          const bundle = peekAppleBundleId(req.body.receipt);
          if (bundle && bundle !== apple?.bundleId) {
            return sendError(res, 403, ONESUB_ERROR_CODE.BUNDLE_ID_MISMATCH, 'Bundle mismatch');
          }
        }
        tenantContext.run(context, () => inner(req, res, next));
      });
    }
    router.use(oneSubErrorHandler);
    router.use((_req, res) => sendError(res, 404, ONESUB_ERROR_CODE.INVALID_INPUT, 'Unknown tenant or route'));
    return { router, close };
  } catch (error) {
    await close();
    throw error;
  }
}
