/**
 * Decoded StoreKit 2 payload shapes and the status they map to.
 */
import type { SubscriptionInfo, OneSubServerConfig } from '@onesub/shared';
import { SUBSCRIPTION_STATUS } from '@onesub/shared';

export type AppleConfig = NonNullable<OneSubServerConfig['apple']>;

/**
 * Decoded Apple signed transaction (JWS payload).
 * Mirrors the fields from App Store Server API / StoreKit 2.
 */
export interface AppleTransactionPayload {
  bundleId?: string;
  productId?: string;
  originalTransactionId?: string;
  transactionId?: string;
  purchaseDate?: number;       // ms since epoch
  originalPurchaseDate?: number;
  expiresDate?: number;        // ms since epoch
  inAppOwnershipType?: string; // 'PURCHASED' | 'FAMILY_SHARED'
  appAccountToken?: string;    // UUID linked at purchase time (= userId for onesub)
  type?: string;               // 'Auto-Renewable Subscription' | 'Consumable' | 'Non-Consumable'
  isUpgraded?: boolean;
  revocationDate?: number;
  /** When the App Store signed this payload (ms) — the snapshot time. */
  signedDate?: number;
  [key: string]: unknown;
}

export const EMPTY_APP_ACCOUNT_TOKEN = '00000000-0000-0000-0000-000000000000';

/**
 * Unity IAP can send Guid.Empty when no Apple account token was configured.
 * Apple includes that sentinel in the signed transaction, so normalize only
 * that exact UUID to an absent token before any account-binding decision.
 */
export function normalizeAppleAppAccountToken(token: string | undefined): string | undefined {
  return token === EMPTY_APP_ACCOUNT_TOKEN ? undefined : token;
}

/**
 * Decoded Apple signed renewal info (JWS payload).
 */
export interface AppleRenewalPayload {
  autoRenewStatus?: number;    // 1 = will renew, 0 = canceled
  expirationIntent?: number;   // 1=Customer canceled, 2=Billing error, etc.
  originalTransactionId?: string;
  productId?: string;
  /** When the App Store signed this renewal info (ms). */
  signedDate?: number;
  /** End of the Billing Grace Period (ms), while the subscription is in one. */
  gracePeriodExpiresDate?: number;
  [key: string]: unknown;
}

/**
 * Derive a SubscriptionStatus from the transaction + renewal payloads.
 */
export function deriveStatus(
  tx: AppleTransactionPayload,
  renewal: AppleRenewalPayload | null
): SubscriptionInfo['status'] {
  if (tx.revocationDate) return SUBSCRIPTION_STATUS.CANCELED;

  const now = Date.now();
  const expires = tx.expiresDate ?? 0;

  if (expires > now) return SUBSCRIPTION_STATUS.ACTIVE;

  // The paid period ended because renewal failed, and Apple is still granting
  // a billing grace period. Without this, any notification type the webhook
  // does not map itself (DID_CHANGE_RENEWAL_STATUS, PRICE_INCREASE, …) arriving
  // during grace re-derived the record as expired and cut access early.
  if ((renewal?.gracePeriodExpiresDate ?? 0) > now) return SUBSCRIPTION_STATUS.GRACE_PERIOD;

  // Expired — check if it was voluntarily canceled
  if (renewal?.autoRenewStatus === 0) return SUBSCRIPTION_STATUS.CANCELED;

  return SUBSCRIPTION_STATUS.EXPIRED;
}
