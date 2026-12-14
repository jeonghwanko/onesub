import { AsyncLocalStorage } from 'node:async_hooks';
import type { CacheAdapter } from './cache.js';

export interface TenantContext {
  id: string;
  cache: CacheAdapter;
  overrides: Map<string, boolean>;
  globalAdminSecret?: string;
}

// Stores, routes and queues are permanently bound to one app. Only helpers
// that historically used process globals need asynchronous context.
export const tenantContext = new AsyncLocalStorage<TenantContext>();

export function scopedKey(key: string): string {
  const context = tenantContext.getStore();
  return context ? 'tenant:' + context.id + ':' + key : key;
}
