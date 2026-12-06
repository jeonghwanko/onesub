/**
 * Google Play Developer API and RTDN payload shapes.
 */


/**
 * Google Play Developer API v3 — SubscriptionPurchaseV2 resource (partial).
 * https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptionsv2/get
 *
 * V2 differences from the deprecated V1 (purchases.subscriptions):
 *   - URL doesn't take productId — one token can map to multiple lineItems
 *   - subscriptionState is a string enum (explicit grace/hold/paused) instead
 *     of being inferred from expiryTime
 *   - lineItems[] carries per-product productId + expiryTime + autoRenewingPlan
 *   - linkedPurchaseToken first-class (upgrade/downgrade chain tracking)
 *   - latestOrderId replaces orderId as the canonical transaction id
 */
export interface GoogleSubscriptionPurchaseV2 {
  kind?: string;                   // 'androidpublisher#subscriptionPurchaseV2'
  startTime?: string;              // RFC3339 (ISO 8601)
  regionCode?: string;
  lineItems?: Array<{
    productId?: string;
    expiryTime?: string;           // RFC3339
    autoRenewingPlan?: {
      autoRenewEnabled?: boolean;
      priceChangeDetails?: unknown;
    };
    prepaidPlan?: {
      allowExtendAfterTime?: string;
    };
    offerDetails?: unknown;
  }>;
  subscriptionState?:
    | 'SUBSCRIPTION_STATE_UNSPECIFIED'
    | 'SUBSCRIPTION_STATE_PENDING'
    | 'SUBSCRIPTION_STATE_ACTIVE'
    | 'SUBSCRIPTION_STATE_PAUSED'
    | 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'
    | 'SUBSCRIPTION_STATE_ON_HOLD'
    | 'SUBSCRIPTION_STATE_CANCELED'
    | 'SUBSCRIPTION_STATE_EXPIRED';
  latestOrderId?: string;
  linkedPurchaseToken?: string;
  externalAccountIdentifiers?: {
    externalAccountId?: string;
    obfuscatedExternalAccountId?: string;
    obfuscatedExternalProfileId?: string;
  };
  acknowledgementState?:
    | 'ACKNOWLEDGEMENT_STATE_UNSPECIFIED'
    | 'ACKNOWLEDGEMENT_STATE_PENDING'
    | 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
  pausedStateContext?: { autoResumeTime?: string };
  canceledStateContext?: unknown;
  testPurchase?: unknown;
  [key: string]: unknown;
}

/**
 * Google RTDN notification types.
 * https://developer.android.com/google/play/billing/rtdn-reference
 */
export const GOOGLE_NOTIFICATION_TYPE = {
  SUBSCRIPTION_RECOVERED: 1,
  SUBSCRIPTION_RENEWED: 2,
  SUBSCRIPTION_CANCELED: 3,
  SUBSCRIPTION_PURCHASED: 4,
  SUBSCRIPTION_ON_HOLD: 5,
  SUBSCRIPTION_IN_GRACE_PERIOD: 6,
  SUBSCRIPTION_RESTARTED: 7,
  SUBSCRIPTION_PRICE_CHANGE_CONFIRMED: 8,
  SUBSCRIPTION_DEFERRED: 9,
  SUBSCRIPTION_PAUSED: 10,
  SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED: 11,
  SUBSCRIPTION_REVOKED: 12,
  SUBSCRIPTION_EXPIRED: 13,
} as const;

export type GoogleNotificationType = (typeof GOOGLE_NOTIFICATION_TYPE)[keyof typeof GOOGLE_NOTIFICATION_TYPE];

/**
 * Parsed Google RTDN inner message.
 */
export interface GoogleDeveloperNotification {
  version?: string;
  packageName: string;
  eventTimeMillis: string;
  subscriptionNotification?: {
    version: string;
    notificationType: GoogleNotificationType;
    purchaseToken: string;
    subscriptionId: string;
  };
  voidedPurchaseNotification?: {
    purchaseToken: string;
    orderId: string;
    /** 1 = Subscription, 2 = One-time product */
    productType: 1 | 2;
    /** 1 = Full refund, 2 = Quantity-based partial refund (consumables) */
    refundType: 1 | 2;
  };
  oneTimeProductNotification?: {
    version: string;
    /** 1 = PURCHASED, 2 = CANCELED */
    notificationType: 1 | 2;
    purchaseToken: string;
    /** Product SKU (productId) */
    sku: string;
  };
  testNotification?: {
    version: string;
  };
}

/**
 * Decoded Google RTDN oneTimeProductNotification — sent when a consumable or
 * non-consumable product is purchased or canceled before acknowledgment.
 *
 * https://developer.android.com/google/play/billing/rtdn-reference#one-time
 */
export interface GoogleOneTimeProductNotification {
  /** 1 = PURCHASED, 2 = CANCELED (user canceled before purchase completed) */
  notificationType: 1 | 2;
  purchaseToken: string;
  /** Product SKU / productId */
  sku: string;
  packageName: string;
}

/**
 * Google Play Developer API v3 — ProductPurchase resource (consumable / non-consumable).
 * https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products
 */
export interface GoogleProductPurchase {
  purchaseTimeMillis?: string;
  purchaseState?: number;       // 0 = Purchased, 1 = Canceled, 2 = Pending
  consumptionState?: number;    // 0 = Not consumed, 1 = Consumed
  orderId?: string;
  /** Account identity set by the client at purchase time (obfuscatedAccountIdAndroid). */
  obfuscatedExternalAccountId?: string;
  [key: string]: unknown;
}
