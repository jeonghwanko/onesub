import { scopedKey } from '../../tenant-context.js';
/**
 * Google OAuth access tokens for a service account, cached and de-duplicated.
 */
import { fetchWithTimeout } from '../../http.js';
import { getDefaultCache } from '../../cache.js';
import { GoogleTokenError } from './errors.js';

/**
 * Per-key in-flight token mint promises. Used to deduplicate concurrent
 * refreshes inside a single process — the cluster-wide cache layer sits in
 * `getDefaultCache()` underneath. Without this map every concurrent caller in
 * the same process would fire a separate network refresh while waiting for
 * the new value to land in Redis / memory.
 */
export const refreshPromises = new Map<string, Promise<string>>();

/**
 * Build the cache key for a given service account.
 *
 * Hashing the key (instead of using it raw) keeps the key length bounded for
 * cache backends that have key-size limits, and avoids leaking partial JSON
 * into log lines that print cache keys.
 */
export function googleTokenCacheKey(serviceAccountKey: string): string {
  let hash = 0;
  for (let i = 0; i < serviceAccountKey.length; i++) {
    hash = (hash * 31 + serviceAccountKey.charCodeAt(i)) | 0;
  }
  return `google:oauth:${hash}`;
}

/**
 * Obtain a Google OAuth2 access token, returning a cached token if it has more
 * than 60 seconds of remaining validity. Google tokens are valid for 3600 seconds,
 * so this avoids a network round-trip on every API call.
 *
 * Cache layer: `getDefaultCache()` (in-memory by default, swappable with
 * Redis / Memcached via `setDefaultCache()`). When the cache is shared across
 * cluster nodes only one node refreshes per TTL window.
 *
 * Promise deduplication prevents a thundering herd inside a single process:
 * concurrent callers that arrive while the token is being refreshed all await
 * the same in-flight request instead of each issuing their own.
 */
export async function getCachedAccessToken(serviceAccountKey: string): Promise<string> {
  const cache = getDefaultCache();
  const cacheKey = scopedKey(googleTokenCacheKey(serviceAccountKey));

  const cached = await cache.get<{ token: string; expiresAt: number }>(cacheKey);
  if (cached && cached.expiresAt - Date.now() > 60_000) {
    return cached.token;
  }

  const inflight = refreshPromises.get(cacheKey);
  if (inflight) return inflight;

  const promise = getAccessToken(serviceAccountKey)
    .then(async (token) => {
      const expiresAt = Date.now() + 3_600_000;
      // TTL slightly under the 1h Google validity — cache eviction matches token expiry.
      await cache.set(cacheKey, { token, expiresAt }, 3_540);
      return token;
    })
    .finally(() => {
      refreshPromises.delete(cacheKey);
    });
  refreshPromises.set(cacheKey, promise);
  return promise;
}

/**
 * Obtain a Google OAuth2 access token using a service account key (JWT assertion flow).
 * The serviceAccountKey is expected to be a JSON string of the service account credentials.
 */
export async function getAccessToken(serviceAccountKey: string): Promise<string> {
  let key: {
    client_email: string;
    private_key: string;
    token_uri?: string;
  };

  try {
    key = JSON.parse(serviceAccountKey) as typeof key;
  } catch {
    throw new Error('[onesub/google] Invalid serviceAccountKey JSON');
  }

  const tokenUri = key.token_uri ?? 'https://oauth2.googleapis.com/token';
  const scope = 'https://www.googleapis.com/auth/androidpublisher';
  const now = Math.floor(Date.now() / 1000);

  // Build a JWT assertion
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: key.client_email,
      scope,
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    })
  ).toString('base64url');

  const signingInput = `${header}.${payload}`;

  // Sign with the private key using the native crypto module
  const { createSign } = await import('crypto');
  const sign = createSign('RSA-SHA256');
  sign.update(signingInput);
  const signature = sign.sign(key.private_key, 'base64url');

  const assertion = `${signingInput}.${signature}`;

  const resp = await fetchWithTimeout(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!resp.ok) {
    throw new GoogleTokenError(resp.status, `[onesub/google] Token request failed: ${resp.status}`);
  }

  const data = (await resp.json()) as { access_token?: string };
  if (!data.access_token) throw new Error('[onesub/google] No access_token in response');
  return data.access_token;
}
