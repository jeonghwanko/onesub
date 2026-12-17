import { scopedKey } from '../../tenant-context.js';
/**
 * App Store Server API authentication: ES256 JWTs, cached and de-duplicated.
 */
import { getDefaultCache } from '../../cache.js';
import { loadJose } from '../../jose.js';
import type { AppleConfig } from './transaction.js';

// ───────────────────────────────────────────────────────────────────────────
// App Store Server API — outbound calls (consumption response, etc.)
// ───────────────────────────────────────────────────────────────────────────

/**
 * JWT cache for the App Store Server API. Apple caps token TTL at 20 minutes;
 * we mint with that TTL and re-use until 60 seconds before expiry (so
 * long-running webhook bursts don't pay the ECDSA-sign cost on every request).
 *
 * Cache backend: `getDefaultCache()` (in-memory by default, swappable with
 * Redis / Memcached via `setDefaultCache()`). When the cache is shared across
 * cluster nodes only one node mints per TTL window.
 *
 * Keyed by `${issuerId}|${keyId}` since rotating either invalidates the JWT.
 * Concurrent mints inside a single process are deduped via `appleJwtMintPromises`.
 */
export const appleJwtMintPromises = new Map<string, Promise<string>>();

export const APPLE_JWT_TTL_MS = 20 * 60 * 1000;
export const APPLE_JWT_REFRESH_BEFORE_MS = 60 * 1000;

/**
 * Mint a JWT for the App Store Server API (audience `appstoreconnect-v1`).
 * Requires keyId, issuerId, and privateKey (PKCS8 ES256 from App Store Connect).
 * Token TTL is capped at 20 minutes per Apple's spec.
 */
export async function makeAppleApiJwt(config: AppleConfig): Promise<string> {
  const { issuerId, keyId, privateKey, bundleId } = config;
  if (!issuerId || !keyId || !privateKey) {
    throw new Error('[onesub/apple] App Store Server API requires issuerId, keyId, and privateKey');
  }

  const cache = getDefaultCache();
  const cacheKey = scopedKey(`apple:jwt:${issuerId}|${keyId}`);
  const now = Date.now();

  const cached = await cache.get<{ token: string; expiresAt: number }>(cacheKey);
  if (cached && cached.expiresAt - now > APPLE_JWT_REFRESH_BEFORE_MS) {
    return cached.token;
  }

  const inflight = appleJwtMintPromises.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async () => {
    const { importPKCS8, SignJWT } = await loadJose();
    const key = await importPKCS8(privateKey, 'ES256');
    const issuedAt = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ bid: bundleId })
      .setProtectedHeader({ alg: 'ES256', kid: keyId, typ: 'JWT' })
      .setIssuer(issuerId)
      .setAudience('appstoreconnect-v1')
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + Math.floor(APPLE_JWT_TTL_MS / 1000))
      .sign(key);
    const expiresAt = Date.now() + APPLE_JWT_TTL_MS;
    // TTL slightly under the 20m spec so cache eviction matches token expiry.
    await cache.set(cacheKey, { token, expiresAt }, 19 * 60);
    return token;
  })().finally(() => {
    appleJwtMintPromises.delete(cacheKey);
  });
  appleJwtMintPromises.set(cacheKey, promise);
  return promise;
}

/** Test-only: clear the Apple JWT cache. Not exported. */
export function clearAppleJwtCacheForTests(): void {
  const cache = getDefaultCache();
  // Best-effort wipe — tests use the in-memory adapter, which exposes clear().
  if ('clear' in cache && typeof (cache as { clear?: () => void }).clear === 'function') {
    (cache as { clear: () => void }).clear();
  }
  appleJwtMintPromises.clear();
}
// Expose for the test suite without polluting the public API surface.
export const __testing = { clearAppleJwtCacheForTests };
