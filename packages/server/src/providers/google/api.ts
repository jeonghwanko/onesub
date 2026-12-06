/**
 * Play Developer API calls: purchase lookups, acknowledge and consume.
 */
import { log } from '../../logger.js';
import { fetchWithTimeout } from '../../http.js';
import { type GoogleConfig, GooglePlayHttpError } from './errors.js';
import type { GoogleProductPurchase, GoogleSubscriptionPurchaseV2 } from './types.js';
import { getCachedAccessToken } from './auth.js';

/**
 * Fetch a subscription purchase from the Google Play Developer API
 * (purchases.subscriptionsv2.get). The v2 endpoint takes only the purchaseToken
 * — the productId comes back in lineItems, which lets one token represent a
 * multi-product subscription.
 */
export async function fetchSubscriptionPurchaseV2(
  packageName: string,
  purchaseToken: string,
  accessToken: string,
): Promise<GoogleSubscriptionPurchaseV2> {
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
    `${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/` +
    `${encodeURIComponent(purchaseToken)}`;

  const resp = await fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new GooglePlayHttpError(resp.status, `[onesub/google] Play API v2 error ${resp.status}: ${body}`);
  }

  return resp.json() as Promise<GoogleSubscriptionPurchaseV2>;
}

/**
 * Fetch a one-time product purchase from the Google Play Developer API.
 * Uses purchases.products instead of purchases.subscriptions.
 */
export async function fetchProductPurchase(
  packageName: string,
  productId: string,
  purchaseToken: string,
  accessToken: string,
): Promise<GoogleProductPurchase> {
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
    `${encodeURIComponent(packageName)}/purchases/products/` +
    `${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;

  const resp = await fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new GooglePlayHttpError(resp.status, `[onesub/google] Play Products API error ${resp.status}: ${body}`);
  }

  return resp.json() as Promise<GoogleProductPurchase>;
}

/**
 * Acknowledge a Google Play subscription purchase.
 * Google auto-refunds purchases that are not acknowledged within 3 days.
 *
 * Idempotent on Google's side: a no-op when the purchase has already been
 * acknowledged. Fire-and-forget — entitlement was already granted, so failures
 * are logged but not surfaced to the caller (operations should monitor logs).
 */
export async function acknowledgeGoogleSubscription(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<void> {
  if (config.mockMode) return;
  if (!config.serviceAccountKey) return;
  if (!config.packageName) return;

  let accessToken: string;
  try {
    accessToken = await getCachedAccessToken(config.serviceAccountKey);
  } catch (err) {
    log.warn('[onesub/google] Could not get access token for subscription ack', { productId, err });
    return;
  }

  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
    `${encodeURIComponent(config.packageName)}/purchases/subscriptions/` +
    `${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`;

  try {
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });

    if (!resp.ok) {
      const body = await resp.text();
      log.warn('[onesub/google] Subscription acknowledge API error — auto-refund risk', {
        httpStatus: resp.status,
        productId,
        responseBody: body,
      });
    }
  } catch (err) {
    log.warn('[onesub/google] Subscription acknowledge network error — auto-refund risk', { productId, err });
  }
}

/**
 * Acknowledge a Google Play one-time product purchase (non-consumable).
 * Consumables do not need this — :consume implicitly acknowledges.
 *
 * Same fire-and-forget semantics as acknowledgeGoogleSubscription.
 */
export async function acknowledgeGoogleProduct(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<void> {
  if (config.mockMode) return;
  if (!config.serviceAccountKey) return;
  if (!config.packageName) return;

  let accessToken: string;
  try {
    accessToken = await getCachedAccessToken(config.serviceAccountKey);
  } catch (err) {
    log.warn('[onesub/google] Could not get access token for product ack', { productId, err });
    return;
  }

  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
    `${encodeURIComponent(config.packageName)}/purchases/products/` +
    `${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`;

  try {
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });

    if (!resp.ok) {
      const body = await resp.text();
      log.warn('[onesub/google] Product acknowledge API error — auto-refund risk', {
        httpStatus: resp.status,
        productId,
        responseBody: body,
      });
    }
  } catch (err) {
    log.warn('[onesub/google] Product acknowledge network error — auto-refund risk', { productId, err });
  }
}

/**
 * Consume a one-time product purchase via the Google Play Developer API.
 * Must be called for consumables after the entitlement is granted to the user.
 * Google auto-refunds unconsumed purchases after 3 days.
 *
 * This function does not throw — callers should log failures and monitor,
 * as the entitlement has already been granted.
 */
export async function consumeGoogleProductReceipt(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<void> {
  if (!config.serviceAccountKey) return;
  if (!config.packageName) return;

  let accessToken: string;
  try {
    accessToken = await getCachedAccessToken(config.serviceAccountKey);
  } catch (err) {
    log.warn('[onesub/google] Could not get access token for consume', { productId, err });
    return;
  }

  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
    `${encodeURIComponent(config.packageName)}/purchases/products/` +
    `${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`;

  try {
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!resp.ok) {
      const body = await resp.text();
      log.warn('[onesub/google] Consume API error — auto-refund risk', {
        httpStatus: resp.status,
        productId,
        responseBody: body,
      });
    }
  } catch (err) {
    log.warn('[onesub/google] Consume network error — auto-refund risk', { productId, err });
  }
}
