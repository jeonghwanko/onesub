/**
 * Receipt and notification decoding: turns verified Apple payloads into
 * `SubscriptionInfo` / product results.
 */
import type { SubscriptionInfo, AppleNotificationPayload } from '@onesub/shared';
import { SUBSCRIPTION_STATUS } from '@onesub/shared';
import { log } from '../../logger.js';
import { isoFromEpochMs, snapshotTimeFromEpochMs } from '../../lifecycle.js';
import { mockValidateAppleSubscription, mockValidateAppleProduct } from '../mock.js';
import {
  type AppleConfig,
  type AppleRenewalPayload,
  type AppleTransactionPayload,
  deriveStatus,
  normalizeAppleAppAccountToken,
} from './transaction.js';
import { decodeJws } from './jws.js';

/**
 * Validate an Apple receipt string.
 *
 * StoreKit 2 receipts are JWS-encoded signed transactions (the `signedTransaction`
 * field from the client). For legacy base64 receipts from StoreKit 1, you would
 * POST to verifyReceipt — that path is left as a stub here because Apple is
 * deprecating it.
 */
export async function validateAppleReceipt(
  receipt: string,
  config: AppleConfig
): Promise<SubscriptionInfo | null> {
  if (config.mockMode) {
    const mock = mockValidateAppleSubscription(receipt);
    if (mock) {
      const boundAccountId = normalizeAppleAppAccountToken(mock.boundAccountId);
      if (boundAccountId) mock.boundAccountId = boundAccountId;
      else delete mock.boundAccountId;
    }
    return mock;
  }
  let tx: AppleTransactionPayload;

  try {
    tx = await decodeJws<AppleTransactionPayload>(receipt, config.skipJwsVerification);
  } catch (err) {
    const preview = receipt.slice(0, 60);
    const parts = receipt.split('.').length;
    log.warn('[onesub/apple] Failed to decode receipt as JWS', {
      receiptPreview: preview,
      receiptLength: receipt.length,
      jwsParts: parts,
      err,
    });
    return null;
  }

  if (!tx.originalTransactionId || !tx.productId || !tx.expiresDate) {
    return null;
  }

  // Validate bundle ID — missing or mismatched both rejected
  if (!tx.bundleId || tx.bundleId !== config.bundleId) {
    log.warn('[onesub/apple] Bundle ID mismatch', { bundleId: tx.bundleId, expected: config.bundleId });
    return null;
  }

  // Reject Sandbox receipts in production unless explicitly allowed.
  // Set ONESUB_ALLOW_SANDBOX=true to permit TestFlight sandbox receipts on
  // production servers (useful during QA before App Store release).
  if (
    process.env['NODE_ENV'] === 'production' &&
    tx.environment !== 'Production' &&
    process.env['ONESUB_ALLOW_SANDBOX'] !== 'true'
  ) {
    log.warn('[onesub/apple] Sandbox receipt rejected in production', { environment: tx.environment });
    return null;
  }

  const status = deriveStatus(tx, null);
  const purchasedAt = tx.originalPurchaseDate ?? tx.purchaseDate ?? Date.now();
  const appAccountToken = normalizeAppleAppAccountToken(tx.appAccountToken);
  // A transaction is true as of when it began — its purchaseDate — not when the
  // device last fetched a signed copy (signedDate). Using purchaseDate keeps a
  // renewal-info notification signed after the period started (auto-renew off,
  // billing failure) from looking older than this receipt. A revoked one is true
  // as of its revocation, so a copy signed before the refund reads as older.
  // Never later than now: a future stamp would make genuine notifications stale.
  const asOfMs = Math.max(tx.purchaseDate ?? 0, tx.revocationDate ?? 0);
  const stateAsOf = snapshotTimeFromEpochMs(asOfMs > 0 ? Math.min(asOfMs, Date.now()) : undefined);
  const signedAt = snapshotTimeFromEpochMs(tx.signedDate);

  return {
    userId: '',  // caller fills this in from the request body
    productId: tx.productId,
    platform: 'apple',
    status,
    expiresAt: new Date(tx.expiresDate).toISOString(),
    originalTransactionId: tx.originalTransactionId,
    purchasedAt: new Date(purchasedAt).toISOString(),
    willRenew: status === SUBSCRIPTION_STATUS.ACTIVE, // refined by renewal info in webhook
    ...(stateAsOf ? { stateAsOf } : {}),
    ...(appAccountToken ? { boundAccountId: appAccountToken } : {}),
    // Transient, like boundAccountId: the validate route uses it to decide
    // whether a sandbox-only test override may apply, then strips it.
    ...(tx.environment === 'Sandbox' ? { sandbox: true } : {}),
    ...(signedAt ? { signedAt } : {}),
  };
}

/**
 * Result of validating an Apple consumable or non-consumable receipt.
 */
export interface AppleProductResult {
  /** Per-transaction unique ID (transactionId, not originalTransactionId) */
  transactionId: string;
  productId: string;
  purchasedAt: string;
  /**
   * appAccountToken baked into the JWS at purchase time (UUID the client passed
   * to StoreKit). When present it binds the purchase to a stable account
   * identity; the validate route rejects attributing/reassigning the purchase to
   * a userId that doesn't match it. Absent for purchases made before the client
   * started setting appAccountToken (backward-compatible).
   */
  appAccountToken?: string;
}

/**
 * Validate an Apple StoreKit 2 JWS signedTransaction for a consumable or
 * non-consumable product.
 *
 * Differences from validateAppleReceipt (subscriptions):
 * - Checks tx.type is 'Consumable' or 'Non-Consumable' (not a subscription)
 * - Uses tx.transactionId (per-purchase unique) instead of originalTransactionId
 * - Enforces a 72-hour receipt age limit to block replay attacks
 * - Does NOT check expiresDate (one-time purchases don't expire)
 */
export async function validateAppleConsumableReceipt(
  signedTransaction: string,
  config: AppleConfig,
  expectedProductId?: string,
): Promise<AppleProductResult | null> {
  if (config.mockMode) {
    const mock = mockValidateAppleProduct(signedTransaction, expectedProductId);
    if (mock) {
      const appAccountToken = normalizeAppleAppAccountToken(mock.appAccountToken);
      if (appAccountToken) mock.appAccountToken = appAccountToken;
      else delete mock.appAccountToken;
    }
    return mock;
  }
  let tx: AppleTransactionPayload;

  try {
    tx = await decodeJws<AppleTransactionPayload>(signedTransaction, config.skipJwsVerification);
  } catch (err) {
    const preview = signedTransaction.slice(0, 60);
    const parts = signedTransaction.split('.').length;
    const looksLikeJws = parts === 3;
    log.warn('[onesub/apple] Failed to decode consumable JWS', {
      receiptPreview: preview,
      receiptLength: signedTransaction.length,
      jwsParts: parts,
      looksLikeJws,
      err,
    });
    return null;
  }

  // bundleId must be present and match
  if (!tx.bundleId || tx.bundleId !== config.bundleId) {
    log.warn('[onesub/apple] Bundle ID mismatch', { bundleId: tx.bundleId, expected: config.bundleId });
    return null;
  }

  // Must be a one-time purchase type (not a subscription)
  //
  // productId and bundleId are what make this line actionable. Without them the
  // warning says only that *someone* sent a subscription to the product endpoint:
  // in 2026-07 eleven of these landed over four days on a host serving several
  // apps, and the logs could not attribute a single one — not to an app, let
  // alone to a product — so nobody could tell whose purchase had just failed.
  if (tx.type !== 'Consumable' && tx.type !== 'Non-Consumable') {
    log.warn('[onesub/apple] Invalid purchase type for product validation', {
      type: tx.type,
      productId: tx.productId ?? expectedProductId,
      bundleId: tx.bundleId,
    });
    return null;
  }

  // Reject Sandbox receipts in production unless explicitly allowed.
  // Set ONESUB_ALLOW_SANDBOX=true to permit TestFlight sandbox receipts on
  // production servers (useful during QA before App Store release).
  if (
    process.env['NODE_ENV'] === 'production' &&
    tx.environment !== 'Production' &&
    process.env['ONESUB_ALLOW_SANDBOX'] !== 'true'
  ) {
    log.warn('[onesub/apple] Sandbox receipt rejected in production', { environment: tx.environment });
    return null;
  }

  if (!tx.productId) {
    log.warn('[onesub/apple] No productId in transaction');
    return null;
  }

  if (expectedProductId && tx.productId !== expectedProductId) {
    log.warn('[onesub/apple] Product ID mismatch', { productId: tx.productId, expected: expectedProductId });
    return null;
  }

  // Reject refunded purchases
  if (tx.revocationDate) {
    log.warn('[onesub/apple] Purchase was revoked/refunded', {
      productId: tx.productId,
      transactionId: tx.transactionId,
    });
    return null;
  }

  // Reject receipts older than the configured window (replay attack
  // prevention). Raise productReceiptMaxAgeHours when validating historical
  // receipts on purpose (migrations from another IAP backend, e2e tests).
  const maxAgeMs = (config.productReceiptMaxAgeHours ?? 72) * 60 * 60 * 1000;
  if (tx.purchaseDate && Date.now() - tx.purchaseDate > maxAgeMs) {
    log.warn('[onesub/apple] Consumable receipt too old', {
      productId: tx.productId,
      maxAgeHours: config.productReceiptMaxAgeHours ?? 72,
      purchaseDate: new Date(tx.purchaseDate).toISOString(),
    });
    return null;
  }

  // For consumables, transactionId is per-purchase unique.
  // originalTransactionId is shared across re-purchases, so it must not be used
  // as the deduplication key for consumables.
  const transactionId = tx.transactionId ?? tx.originalTransactionId;
  if (!transactionId) {
    log.warn('[onesub/apple] No transactionId in consumable transaction', { productId: tx.productId });
    return null;
  }

  return {
    transactionId,
    productId: tx.productId,
    purchasedAt: tx.purchaseDate
      ? new Date(tx.purchaseDate).toISOString()
      : new Date().toISOString(),
    appAccountToken: normalizeAppleAppAccountToken(tx.appAccountToken),
  };
}

/**
 * Decode an Apple Server Notification V2 payload.
 * Returns the derived subscription update to be merged into the store.
 */
export async function decodeAppleNotification(
  payload: AppleNotificationPayload,
  skipJwsVerification = false
): Promise<{
  originalTransactionId: string;
  /** Per-transaction id (different from originalTransactionId for consumables / re-purchases). */
  transactionId: string | null;
  /** 'Auto-Renewable Subscription' | 'Consumable' | 'Non-Consumable' | 'Non-Renewing Subscription' */
  type: string | null;
  productId: string | null;
  bundleId: string | null;
  /** 'Production' | 'Sandbox' — drives which Apple API host to call back. */
  environment: 'Production' | 'Sandbox';
  status: SubscriptionInfo['status'];
  willRenew: boolean;
  /** May be null for non-subscription notifications (consumable refund). */
  expiresAt: string | null;
  /**
   * UUID the app set via setAppAccountToken at purchase time. For onesub this
   * maps directly to userId. Present for both PURCHASED and FAMILY_SHARED
   * ownership types when the host linked a user account at checkout time.
   * Null when not set (sandbox, or host didn't call setAppAccountToken).
   */
  appAccountToken: string | null;
  /**
   * 'PURCHASED' — the user bought this directly.
   * 'FAMILY_SHARED' — a family member of the purchaser. The originalTransactionId
   * and appAccountToken belong to the family member, not the purchaser.
   */
  inAppOwnershipType: string | null;
  /** End of the billing grace period, when the renewal info carries one. */
  gracePeriodExpiresAt: string | null;
} | null> {
  // Summary notifications (RENEWAL_EXTENSION/SUMMARY) carry `summary` instead
  // of `data`, and TEST carries no transaction — nothing to apply for either.
  if (!payload.data?.signedTransactionInfo) return null;
  const { signedTransactionInfo, signedRenewalInfo } = payload.data;

  let tx: AppleTransactionPayload;
  let renewal: AppleRenewalPayload | null = null;

  try {
    tx = await decodeJws<AppleTransactionPayload>(signedTransactionInfo, skipJwsVerification);
  } catch {
    return null;
  }

  try {
    renewal = await decodeJws<AppleRenewalPayload>(signedRenewalInfo, skipJwsVerification);
  } catch {
    // renewal info is optional for some notification types
  }

  // expiresDate is only required for subscription notifications.
  // Consumable / non-consumable refund notifications (REFUND for IAP) have no expiry.
  if (!tx.originalTransactionId) return null;

  const status = deriveStatus(tx, renewal);
  const willRenew = renewal?.autoRenewStatus === 1;

  // environment is on the notification data envelope but Apple also includes
  // it inside the signed transaction payload. Prefer the JWS-protected one.
  const txEnv = (tx as { environment?: string }).environment;
  const dataEnv = payload.data.environment;
  const environment: 'Production' | 'Sandbox' =
    txEnv === 'Sandbox' || dataEnv === 'Sandbox' ? 'Sandbox' : 'Production';

  return {
    originalTransactionId: tx.originalTransactionId,
    transactionId: tx.transactionId ?? null,
    type: tx.type ?? null,
    productId: tx.productId ?? null,
    bundleId: tx.bundleId ?? payload.data.bundleId ?? null,
    environment,
    status,
    willRenew,
    expiresAt: tx.expiresDate ? new Date(tx.expiresDate).toISOString() : null,
    appAccountToken: normalizeAppleAppAccountToken(tx.appAccountToken) ?? null,
    inAppOwnershipType: tx.inAppOwnershipType ?? null,
    gracePeriodExpiresAt: isoFromEpochMs(renewal?.gracePeriodExpiresDate) ?? null,
  };
}
