/**
 * App Store Server API calls: consumption responses, subscription status
 * and transaction history.
 */
import type { SubscriptionInfo, AppleConsumptionRequest } from '@onesub/shared';
import { SUBSCRIPTION_STATUS } from '@onesub/shared';
import { log } from '../../logger.js';
import { isoFromEpochMs, snapshotTimeFromEpochMs } from '../../lifecycle.js';
import { fetchWithTimeout } from '../../http.js';
import {
  type AppleConfig,
  type AppleRenewalPayload,
  type AppleTransactionPayload,
  normalizeAppleAppAccountToken,
} from './transaction.js';
import { decodeJws } from './jws.js';
import { makeAppleApiJwt } from './api-jwt.js';

/**
 * PUT a ConsumptionRequest to Apple's
 * /inApps/v1/transactions/consumption/{transactionId} endpoint.
 *
 * Apple sends CONSUMPTION_REQUEST notifications when a customer asks for a
 * refund on a consumable. Without a response Apple has no usage signal and
 * tends to grant the refund. This call provides the data Apple uses to weigh
 * the refund decision.
 *
 * Fire-and-forget: failures are logged, never thrown — the webhook should
 * still 200 to Apple even if our outbound call fails.
 */
export async function sendAppleConsumptionResponse(
  transactionId: string,
  body: AppleConsumptionRequest,
  config: AppleConfig,
  options?: { sandbox?: boolean },
): Promise<void> {
  if (config.mockMode) return;

  let jwt: string;
  try {
    jwt = await makeAppleApiJwt(config);
  } catch (err) {
    log.warn('[onesub/apple] Cannot send consumption response — JWT mint failed', { transactionId, err });
    return;
  }

  const host = options?.sandbox
    ? 'api.storekit-sandbox.itunes.apple.com'
    : 'api.storekit.itunes.apple.com';
  const url = `https://${host}/inApps/v1/transactions/consumption/${encodeURIComponent(transactionId)}`;

  try {
    const resp = await fetchWithTimeout(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text();
      log.warn('[onesub/apple] Consumption response API error', {
        httpStatus: resp.status,
        transactionId,
        responseBody: text,
      });
    }
  } catch (err) {
    log.warn('[onesub/apple] Consumption response network error', { transactionId, err });
  }
}

/**
 * Apple's status code in the GET /inApps/v1/subscriptions/{originalTxId} response.
 * https://developer.apple.com/documentation/appstoreserverapi/status
 */
export const APPLE_SUBSCRIPTION_STATUS_CODE = {
  ACTIVE: 1,
  EXPIRED: 2,
  BILLING_RETRY: 3,
  GRACE_PERIOD: 4,
  REVOKED: 5,
} as const;

export function mapAppleStatusCode(code: number): SubscriptionInfo['status'] {
  switch (code) {
    case APPLE_SUBSCRIPTION_STATUS_CODE.ACTIVE:
      return SUBSCRIPTION_STATUS.ACTIVE;
    case APPLE_SUBSCRIPTION_STATUS_CODE.GRACE_PERIOD:
      return SUBSCRIPTION_STATUS.GRACE_PERIOD;
    case APPLE_SUBSCRIPTION_STATUS_CODE.BILLING_RETRY:
      return SUBSCRIPTION_STATUS.ON_HOLD;
    case APPLE_SUBSCRIPTION_STATUS_CODE.REVOKED:
      return SUBSCRIPTION_STATUS.CANCELED;
    case APPLE_SUBSCRIPTION_STATUS_CODE.EXPIRED:
    default:
      return SUBSCRIPTION_STATUS.EXPIRED;
  }
}

/**
 * Shape of the GET /inApps/v1/subscriptions/{originalTransactionId} response.
 * Only the fields we read.
 */
export interface AppleSubscriptionStatusResponse {
  data?: Array<{
    subscriptionGroupIdentifier?: string;
    lastTransactions?: Array<{
      originalTransactionId?: string;
      status?: number;
      signedTransactionInfo?: string;
      signedRenewalInfo?: string;
    }>;
  }>;
  bundleId?: string;
  environment?: 'Production' | 'Sandbox';
}

/**
 * Fetch the current state of a subscription directly from Apple's App Store
 * Server API — the canonical source of truth when webhooks have been missed,
 * delivered out of order, or the local store has no record at all.
 *
 * GET /inApps/v1/subscriptions/{originalTransactionId}
 * https://developer.apple.com/documentation/appstoreserverapi/get_all_subscription_statuses
 *
 * Returns null on:
 *   - Missing API credentials (issuerId/keyId/privateKey)
 *   - Network or auth failure
 *   - Empty response (transaction not found)
 *
 * Hosts can call this directly (e.g. from a reconciliation cron) or it runs
 * automatically as the unknown-transaction fallback inside the Apple webhook.
 */
export async function fetchAppleSubscriptionStatus(
  originalTransactionId: string,
  config: AppleConfig,
  options?: { sandbox?: boolean },
): Promise<SubscriptionInfo | null> {
  if (config.mockMode) return null;

  let jwt: string;
  try {
    jwt = await makeAppleApiJwt(config);
  } catch (err) {
    log.warn('[onesub/apple] Cannot fetch subscription status — JWT mint failed', {
      originalTransactionId,
      err,
    });
    return null;
  }

  const host = options?.sandbox
    ? 'api.storekit-sandbox.itunes.apple.com'
    : 'api.storekit.itunes.apple.com';
  const url = `https://${host}/inApps/v1/subscriptions/${encodeURIComponent(originalTransactionId)}`;

  let body: AppleSubscriptionStatusResponse;
  try {
    const resp = await fetchWithTimeout(url, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (!resp.ok) {
      const text = await resp.text();
      log.warn('[onesub/apple] Status API error', {
        httpStatus: resp.status,
        originalTransactionId,
        responseBody: text,
      });
      return null;
    }
    body = (await resp.json()) as AppleSubscriptionStatusResponse;
  } catch (err) {
    log.warn('[onesub/apple] Status API network error', { originalTransactionId, err });
    return null;
  }

  // Find the lastTransactions entry matching the requested originalTransactionId.
  // Apple groups by subscriptionGroupIdentifier; one originalTxId is in exactly one group.
  const entry = body.data
    ?.flatMap((g) => g.lastTransactions ?? [])
    .find((t) => t.originalTransactionId === originalTransactionId);

  if (!entry || entry.status == null || !entry.signedTransactionInfo) {
    log.warn('[onesub/apple] Status API returned no matching transaction', { originalTransactionId });
    return null;
  }

  let tx: AppleTransactionPayload;
  try {
    tx = await decodeJws<AppleTransactionPayload>(entry.signedTransactionInfo, config.skipJwsVerification);
  } catch (err) {
    log.warn('[onesub/apple] Failed to decode signedTransactionInfo from Status API', {
      originalTransactionId,
      err,
    });
    return null;
  }

  let renewal: AppleRenewalPayload | null = null;
  if (entry.signedRenewalInfo) {
    try {
      renewal = await decodeJws<AppleRenewalPayload>(entry.signedRenewalInfo, config.skipJwsVerification);
    } catch {
      // renewal info is optional
    }
  }

  if (!tx.productId || !tx.expiresDate) {
    log.warn('[onesub/apple] Status API transaction missing productId or expiresDate', {
      originalTransactionId,
      productId: tx.productId,
    });
    return null;
  }

  const status = mapAppleStatusCode(entry.status);
  const purchasedAt = tx.originalPurchaseDate ?? tx.purchaseDate ?? Date.now();
  const graceEnds = isoFromEpochMs(renewal?.gracePeriodExpiresDate);

  return {
    userId: '',  // caller fills this in
    productId: tx.productId,
    platform: 'apple',
    status,
    expiresAt: new Date(tx.expiresDate).toISOString(),
    // During a billing grace period access runs past the paid period's end.
    ...(status === SUBSCRIPTION_STATUS.GRACE_PERIOD && graceEnds ? { gracePeriodExpiresAt: graceEnds } : {}),
    originalTransactionId,
    purchasedAt: new Date(purchasedAt).toISOString(),
    willRenew: renewal?.autoRenewStatus === 1,
    // A live read, stamped with Apple's own signing time rather than our clock,
    // so it orders against notification signedDates without clock skew.
    stateAsOf: snapshotTimeFromEpochMs(Math.max(tx.signedDate ?? 0, (renewal?.signedDate as number | undefined) ?? 0)) ?? new Date().toISOString(),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// App Store Server API — Transaction History
// ───────────────────────────────────────────────────────────────────────────

export interface AppleTransactionHistoryResponse {
  signedTransactions?: string[];
  revision?: string;
  hasMore?: boolean;
  bundleId?: string;
  appAppleId?: number;
  environment?: 'Production' | 'Sandbox';
}

/**
 * Decoded lightweight transaction record from transaction history.
 */
export interface AppleTransactionRecord {
  originalTransactionId: string;
  transactionId: string;
  productId: string;
  type: string;
  purchasedAt: string;
  expiresAt: string | null;
  appAccountToken: string | null;
  inAppOwnershipType: string | null;
  revocationDate: string | null;
}

/**
 * Pagination safety cap for the Transaction History API. Apple returns ~20
 * transactions per page, so 50 pages ≈ 1000 transactions — far beyond any
 * realistic single-subscription history. Guards against a misbehaving
 * endpoint keeping the loop alive forever.
 */
export const MAX_HISTORY_PAGES = 50;

/**
 * Fetch all transactions for an originalTransactionId from the App Store
 * Transaction History API (GET /inApps/v2/history/{originalTransactionId}).
 *
 * Paginates automatically until `hasMore` is false. Returns all decoded
 * transaction records, oldest-first (Apple's default sort).
 *
 * Returns null when API credentials are missing or the call fails.
 */
export async function fetchAppleTransactionHistory(
  originalTransactionId: string,
  config: AppleConfig,
  options?: { sandbox?: boolean },
): Promise<AppleTransactionRecord[] | null> {
  if (config.mockMode) return null;

  let jwt: string;
  try {
    jwt = await makeAppleApiJwt(config);
  } catch (err) {
    log.warn('[onesub/apple] Cannot fetch transaction history — JWT mint failed', {
      originalTransactionId,
      err,
    });
    return null;
  }

  const host = options?.sandbox
    ? 'api.storekit-sandbox.itunes.apple.com'
    : 'api.storekit.itunes.apple.com';

  const results: AppleTransactionRecord[] = [];
  let revision: string | undefined;
  let pageCount = 0;

  for (;;) {
    const url = new URL(`https://${host}/inApps/v2/history/${encodeURIComponent(originalTransactionId)}`);
    if (revision) url.searchParams.set('revision', revision);

    let page: AppleTransactionHistoryResponse;
    try {
      const resp = await fetchWithTimeout(url.toString(), {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      if (!resp.ok) {
        const text = await resp.text();
        log.warn('[onesub/apple] Transaction History API error', {
          httpStatus: resp.status,
          originalTransactionId,
          responseBody: text,
        });
        return null;
      }
      page = (await resp.json()) as AppleTransactionHistoryResponse;
    } catch (err) {
      log.warn('[onesub/apple] Transaction History API network error', { originalTransactionId, err });
      return null;
    }

    for (const signed of page.signedTransactions ?? []) {
      try {
        const tx = await decodeJws<AppleTransactionPayload>(signed, config.skipJwsVerification);
        if (!tx.originalTransactionId || !tx.transactionId || !tx.productId) continue;
        results.push({
          originalTransactionId: tx.originalTransactionId,
          transactionId: tx.transactionId,
          productId: tx.productId,
          type: tx.type ?? 'Unknown',
          purchasedAt: tx.purchaseDate ? new Date(tx.purchaseDate).toISOString() : new Date().toISOString(),
          expiresAt: tx.expiresDate ? new Date(tx.expiresDate).toISOString() : null,
          appAccountToken: normalizeAppleAppAccountToken(tx.appAccountToken) ?? null,
          inAppOwnershipType: tx.inAppOwnershipType ?? null,
          revocationDate: tx.revocationDate ? new Date(tx.revocationDate).toISOString() : null,
        });
      } catch {
        // skip malformed JWS entries
      }
    }

    pageCount++;
    if (!page.hasMore) break;
    // Infinite-loop guards: `hasMore: true` with a missing or unchanged
    // revision cursor would refetch the same page forever.
    if (!page.revision || page.revision === revision) {
      log.warn(
        '[onesub/apple] Transaction History API returned hasMore without a new revision cursor — stopping pagination (partial history returned)',
        { originalTransactionId, pageCount },
      );
      break;
    }
    if (pageCount >= MAX_HISTORY_PAGES) {
      log.warn('[onesub/apple] Transaction History pagination hit the page cap — stopping (partial history returned)', {
        originalTransactionId,
        maxPages: MAX_HISTORY_PAGES,
      });
      break;
    }
    revision = page.revision;
  }

  return results;
}
