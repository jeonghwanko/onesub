/**
 * Receipt validation: turns Play purchase resources into `SubscriptionInfo` /
 * product results.
 */
import type { SubscriptionInfo } from '@onesub/shared';
import { SUBSCRIPTION_STATUS } from '@onesub/shared';
import { log } from '../../logger.js';
import { mockValidateGoogleSubscription, mockValidateGoogleProduct } from '../mock.js';
import { ProviderUnavailableError } from '../errors.js';
import { type GoogleConfig, googleUnavailable, isGoogleReceiptRejection } from './errors.js';
import type { GoogleProductPurchase, GoogleSubscriptionPurchaseV2 } from './types.js';
import { getCachedAccessToken } from './auth.js';
import { fetchProductPurchase, fetchSubscriptionPurchaseV2 } from './api.js';

/**
 * Map a v2 subscriptionState string to onesub SubscriptionStatus.
 *
 * Returns null when the state is unrecognised or PENDING (initial purchase
 * not yet settled — entitlement should not be granted yet).
 */
export function deriveStatusV2(
  state: GoogleSubscriptionPurchaseV2['subscriptionState'],
): SubscriptionInfo['status'] | null {
  switch (state) {
    case 'SUBSCRIPTION_STATE_ACTIVE':
      return SUBSCRIPTION_STATUS.ACTIVE;
    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD':
      return SUBSCRIPTION_STATUS.GRACE_PERIOD;
    case 'SUBSCRIPTION_STATE_ON_HOLD':
      return SUBSCRIPTION_STATUS.ON_HOLD;
    case 'SUBSCRIPTION_STATE_PAUSED':
      return SUBSCRIPTION_STATUS.PAUSED;
    case 'SUBSCRIPTION_STATE_CANCELED':
      return SUBSCRIPTION_STATUS.CANCELED;
    case 'SUBSCRIPTION_STATE_EXPIRED':
      return SUBSCRIPTION_STATUS.EXPIRED;
    case 'SUBSCRIPTION_STATE_PENDING':
    case 'SUBSCRIPTION_STATE_UNSPECIFIED':
    default:
      return null;
  }
}

/**
 * Public, 0.27-compatible form of `validateGoogleReceiptOrThrow`: `null` for any
 * failure, including Play being unavailable. Hosts call this directly (e.g. to
 * pre-check a purchase token), so its contract stays as it was. onesub's own
 * routes use the throwing form, to answer an outage with a retryable 503.
 */
export async function validateGoogleReceipt(
  receipt: string,
  productId: string,
  config: GoogleConfig,
): Promise<SubscriptionInfo | null> {
  try {
    return await validateGoogleReceiptOrThrow(receipt, productId, config);
  } catch (err) {
    if (err instanceof ProviderUnavailableError && !config.mockMode) return null;
    throw err;
  }
}

/**
 * Validate a Google Play purchase token via purchases.subscriptionsv2.get.
 *
 * The productId argument is used to pick the matching `lineItems` entry. If
 * the response has no lineItem with that productId, validation fails — the
 * token does not entitle the caller to that product. (For multi-product
 * subscriptions, callers can read other lineItems out of the API directly.)
 *
 * @param receipt    The purchaseToken from the client (Google Play Billing)
 * @param productId  Expected subscription productId — must match a lineItem
 * @param config     Google config with packageName + optional serviceAccountKey
 */
export async function validateGoogleReceiptOrThrow(
  receipt: string,
  productId: string,
  config: GoogleConfig
): Promise<SubscriptionInfo | null> {
  if (config.mockMode) return mockValidateGoogleSubscription(receipt, productId);
  if (!config.serviceAccountKey) {
    log.warn('[onesub/google] No serviceAccountKey provided — cannot call Play API', { productId });
    return null;
  }
  if (!config.packageName) {
    log.warn('[onesub/google] No packageName provided — cannot call Play API', { productId });
    return null;
  }

  // Live state as of the moment we asked. Taken before the call, so an event
  // that lands while the request is in flight is never mistaken for older.
  const stateAsOf = new Date().toISOString();
  let purchase: GoogleSubscriptionPurchaseV2;
  try {
    const token = await getCachedAccessToken(config.serviceAccountKey);
    purchase = await fetchSubscriptionPurchaseV2(config.packageName, receipt, token);
  } catch (err) {
    log.error('[onesub/google] Receipt validation failed', {
      productId,
      packageName: config.packageName,
      err,
    });
    if (isGoogleReceiptRejection(err)) return null;
    throw googleUnavailable(err);
  }

  const status = deriveStatusV2(purchase.subscriptionState);
  if (!status) {
    log.warn('[onesub/google] Unrecognised or pending subscriptionState — rejecting', {
      productId,
      subscriptionState: purchase.subscriptionState,
    });
    return null;
  }

  // Pick the lineItem matching the requested productId. v2 supports multi-product
  // subscriptions so the same token can carry several lineItems; we only entitle
  // the caller for the productId they explicitly asked about.
  const lineItem = purchase.lineItems?.find((item) => item.productId === productId);
  if (!lineItem) {
    log.warn('[onesub/google] productId not found in subscription lineItems', {
      productId,
      availableProductIds: purchase.lineItems?.map((i) => i.productId) ?? [],
    });
    return null;
  }

  const expiresAt = lineItem.expiryTime ?? new Date().toISOString();
  const purchasedAt = purchase.startTime ?? new Date().toISOString();
  const willRenew = lineItem.autoRenewingPlan?.autoRenewEnabled ?? false;

  // Surface autoResumeTime only when the subscription is actually paused —
  // pausedStateContext is undefined for any other state, but be defensive in
  // case Google starts including it on adjacent states (e.g. recently-resumed).
  const autoResumeTime =
    status === SUBSCRIPTION_STATUS.PAUSED
      ? purchase.pausedStateContext?.autoResumeTime
      : undefined;

  const boundAccountId = purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId;

  return {
    userId: '',  // caller fills this in
    productId,
    platform: 'google',
    status,
    expiresAt,
    // Keyed by the purchaseToken, NOT latestOrderId: RTDN webhooks and
    // linkedPurchaseToken chains only carry the token, so records keyed by
    // order id are invisible to the entire webhook lifecycle (refund/cancel/
    // renewal would never find them).
    originalTransactionId: receipt,
    purchasedAt,
    willRenew,
    // Surface the linked token so host apps (and our webhook userId-continuity
    // logic) can follow upgrade/downgrade chains.
    linkedPurchaseToken: purchase.linkedPurchaseToken,
    autoResumeTime,
    stateAsOf,
    ...(boundAccountId ? { boundAccountId } : {}),
  };
}

/**
 * Result of validating a Google Play product (consumable / non-consumable) receipt.
 */
export interface GoogleProductResult {
  /** orderId — unique per Google Play transaction, safe deduplication key */
  transactionId: string;
  purchasedAt: string;
  /**
   * Account identity the client baked in at purchase time
   * (`obfuscatedAccountIdAndroid` → Play `obfuscatedExternalAccountId`). When
   * present the validate route rejects attributing/reassigning the purchase to
   * a non-matching userId. Absent for purchases made before the client set it
   * (backward-compatible).
   */
  obfuscatedExternalAccountId?: string;
  /**
   * Google reports this token as already consumed. That is *not* by itself a
   * replay: onesub consumes a consumable as soon as it validates it, so every
   * legitimate re-validation of a purchase we already recorded — an in-session
   * restore, a pending order the client re-surfaces, a retry after a dropped
   * response — arrives with this set.
   *
   * The caller decides: consumed **and** already in the purchase store is an
   * idempotent restore; consumed with **no** record is a token something else
   * consumed, which is the actual replay signal.
   */
  alreadyConsumed?: boolean;
}

/**
 * Validate a Google Play purchase token for a one-time product (consumable or
 * non-consumable). Uses purchases.products, not purchases.subscriptions.
 *
 * Security checks applied beyond basic API verification:
 * - purchaseState must be 0 (completed)
 * - consumptionState checked for consumables: already-consumed tokens indicate replay
 * - Receipt age limited to 72 hours
 * - orderId used as transactionId (per-purchase unique, unlike purchaseToken)
 */
export async function validateGoogleProductReceipt(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
  type: 'consumable' | 'non_consumable' = 'non_consumable',
): Promise<GoogleProductResult | null> {
  if (config.mockMode) return mockValidateGoogleProduct(purchaseToken, productId);
  if (!config.serviceAccountKey) {
    log.warn('[onesub/google] No serviceAccountKey — cannot validate product receipt', { productId });
    return null;
  }
  if (!config.packageName) {
    log.warn('[onesub/google] No packageName — cannot validate product receipt', { productId });
    return null;
  }

  let purchase: GoogleProductPurchase;
  try {
    const token = await getCachedAccessToken(config.serviceAccountKey);
    purchase = await fetchProductPurchase(config.packageName, productId, purchaseToken, token);
  } catch (err) {
    log.error('[onesub/google] Product receipt validation failed', {
      productId,
      packageName: config.packageName,
      type,
      err,
    });
    if (isGoogleReceiptRejection(err)) return null;
    throw googleUnavailable(err);
  }

  // purchaseState 0 = completed (1 = canceled, 2 = pending)
  if (purchase.purchaseState !== 0) {
    log.warn('[onesub/google] Purchase not completed', {
      productId,
      purchaseState: purchase.purchaseState,
      orderId: purchase.orderId,
    });
    return null;
  }

  // For consumables, consumptionState 1 means the token has already been consumed.
  //
  // This used to return null, which the route turned into an authoritative 422
  // "receipt validation failed". That made the idempotent-restore path below
  // unreachable for Android consumables: onesub consumes a token the moment it
  // validates it, so any *legitimate* second look at a purchase we already
  // recorded — a restore, a re-surfaced pending order, a retry after a dropped
  // response — was answered as a rejected receipt. The client reads an
  // authoritative rejection as final, stops retrying, and never confirms the
  // order, so a purchase onesub itself had recorded was lost to the player.
  //
  // Report it instead and let the route decide, because only the route can tell
  // the two cases apart by looking for the recorded purchase.
  const alreadyConsumed = type === 'consumable' && purchase.consumptionState === 1;

  // Reject receipts older than the configured window (see
  // productReceiptMaxAgeHours — raise it for migrations / e2e).
  if (purchase.purchaseTimeMillis) {
    const purchaseTime = parseInt(purchase.purchaseTimeMillis, 10);
    const maxAgeMs = (config.productReceiptMaxAgeHours ?? 72) * 60 * 60 * 1000;
    if (Date.now() - purchaseTime > maxAgeMs) {
      log.warn('[onesub/google] Product receipt too old', {
        productId,
        orderId: purchase.orderId,
        maxAgeHours: config.productReceiptMaxAgeHours ?? 72,
        purchaseDate: new Date(purchaseTime).toISOString(),
      });
      return null;
    }
  }

  if (!purchase.orderId) {
    log.warn('[onesub/google] No orderId in product purchase', { productId });
    return null;
  }

  return {
    transactionId: purchase.orderId,
    purchasedAt: purchase.purchaseTimeMillis
      ? new Date(parseInt(purchase.purchaseTimeMillis, 10)).toISOString()
      : new Date().toISOString(),
    obfuscatedExternalAccountId: purchase.obfuscatedExternalAccountId,
    alreadyConsumed,
  };
}
