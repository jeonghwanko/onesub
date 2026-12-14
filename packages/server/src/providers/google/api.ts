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

// The outbox needs a definitive result. Keep the public helpers non-throwing
// for callers that have already granted the entitlement.
export async function performGoogleAction(
  operation: 'subscription' | 'product' | 'consume',
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<boolean> {
  if (config.mockMode || !config.serviceAccountKey || !config.packageName) return false;
  const consume = operation === 'consume';
  const resource = operation === 'subscription' ? 'subscriptions' : 'products';
  const url =
    'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
    encodeURIComponent(config.packageName) + '/purchases/' + resource + '/' +
    encodeURIComponent(productId) + '/tokens/' + encodeURIComponent(purchaseToken) +
    (consume ? ':consume' : ':acknowledge');

  try {
    const accessToken = await getCachedAccessToken(config.serviceAccountKey);
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        ...(!consume && { 'Content-Type': 'application/json' }),
      },
      ...(!consume && { body: '{}' }),
    });
    if (resp.ok) return true;
    await resp.body?.cancel();
    // A worker can die between Play consuming a token and removing the
    // job. Verify that state before considering a rejected retry complete.
    if (consume && (resp.status === 400 || resp.status === 409)) {
      const product = await fetchProductPurchase(config.packageName, productId, purchaseToken, accessToken);
      if (product.consumptionState === 1) return true;
    }
    log.warn('[onesub/google] Play operation failed — auto-refund risk', { kind: operation, productId, httpStatus: resp.status });
  } catch {
    // Transport errors may contain the complete URL, including the token.
    log.warn('[onesub/google] Play operation unavailable — auto-refund risk', { kind: operation, productId });
  }
  return false;
}

export async function acknowledgeGoogleSubscription(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<void> {
  await performGoogleAction('subscription', purchaseToken, productId, config);
}

export async function acknowledgeGoogleProduct(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<void> {
  await performGoogleAction('product', purchaseToken, productId, config);
}

export async function consumeGoogleProductReceipt(
  purchaseToken: string,
  productId: string,
  config: GoogleConfig,
): Promise<void> {
  await performGoogleAction('consume', purchaseToken, productId, config);
}
