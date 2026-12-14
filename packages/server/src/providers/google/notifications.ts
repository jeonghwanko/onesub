/**
 * Real-time developer notification (RTDN) decoding and classification.
 */
import type { GoogleNotificationPayload } from '@onesub/shared';
import { log } from '../../logger.js';
import { snapshotTimeFromEpochMs } from '../../lifecycle.js';
import {
  GOOGLE_NOTIFICATION_TYPE,
  type GoogleDeveloperNotification,
  type GoogleNotificationType,
  type GoogleOneTimeProductNotification,
} from './types.js';

function parseNotification(payload: GoogleNotificationPayload): GoogleDeveloperNotification | null {
  try {
    const json = Buffer.from(payload.message.data, 'base64').toString('utf-8');
    return JSON.parse(json) as GoogleDeveloperNotification | null;
  } catch {
    return null;
  }
}

/** Decode once per delivery, preserving refund precedence. */
export function decodeGoogleEvent(payload: GoogleNotificationPayload) {
  const data = parseNotification(payload);
  if (!data) return null;
  const voided = readVoided(data);
  if (voided) return { kind: 'voided' as const, voided };
  const oneTimeProduct = readProduct(data);
  if (oneTimeProduct) return { kind: 'oneTimeProduct' as const, oneTimeProduct };
  const notification = readSubscription(data);
  return notification ? { kind: 'subscription' as const, notification } : null;
}

/**
 * Decode a Google RTDN Pub/Sub notification.
 * Returns the extracted subscription notification data, or null for test pings
 * and notification kinds handled by other decoders (e.g. voided purchases).
 */
export function decodeGoogleNotification(payload: GoogleNotificationPayload) {
  const data = parseNotification(payload);
  return data ? readSubscription(data) : null;
}

function readSubscription(notification: GoogleDeveloperNotification): {
  notificationType: GoogleNotificationType;
  purchaseToken: string;
  subscriptionId: string;
  packageName: string;
  /** The RTDN's eventTimeMillis as ISO — its snapshot time (see lifecycle.ts). */
  stateAsOf?: string;
} | null {
  if (!notification.subscriptionNotification) {
    // test notification, voided purchase, or unsupported type
    return null;
  }

  const { notificationType, purchaseToken, subscriptionId } = notification.subscriptionNotification;
  const stateAsOf = snapshotTimeFromEpochMs(notification.eventTimeMillis);

  return {
    notificationType,
    purchaseToken,
    subscriptionId,
    packageName: notification.packageName,
    ...(stateAsOf ? { stateAsOf } : {}),
  };
}

/**
 * Decoded Google RTDN voidedPurchaseNotification — sent when a purchase
 * (subscription or one-time product) is refunded, charged back, or revoked.
 *
 * https://developer.android.com/google/play/billing/rtdn-reference#voided-purchase
 */
export interface GoogleVoidedNotification {
  /** Subscription purchaseToken or one-time product purchaseToken */
  purchaseToken: string;
  /** GPA.* — matches the orderId stored as transactionId for one-time products */
  orderId: string;
  /** 1 = Subscription, 2 = One-time product */
  productType: 1 | 2;
  /** 1 = Full refund, 2 = Quantity-based partial refund (consumables) */
  refundType: 1 | 2;
  packageName: string;
  /** The RTDN's eventTimeMillis as ISO — when the refund happened (see lifecycle.ts). */
  stateAsOf?: string;
}

/**
 * Decode a Google RTDN voidedPurchaseNotification, if the payload is one.
 * Returns null when the payload is a different notification kind.
 */
export function decodeGoogleVoidedNotification(payload: GoogleNotificationPayload) {
  const data = parseNotification(payload);
  return data ? readVoided(data) : null;
}

function readVoided(
  notification: GoogleDeveloperNotification,
): GoogleVoidedNotification | null {
  if (!notification.voidedPurchaseNotification) return null;

  const { purchaseToken, orderId, productType, refundType } = notification.voidedPurchaseNotification;
  const stateAsOf = snapshotTimeFromEpochMs(notification.eventTimeMillis);

  return {
    purchaseToken,
    orderId,
    productType,
    refundType,
    packageName: notification.packageName,
    ...(stateAsOf ? { stateAsOf } : {}),
  };
}

/**
 * Decode a Google RTDN oneTimeProductNotification, if the payload is one.
 * Returns null when the payload is a different notification kind.
 *
 * Note: the notification does NOT carry userId context. For PURCHASED, the
 * receipt must be acknowledged via acknowledgeGoogleProduct to prevent the
 * 3-day auto-refund window. The userId is only known after the client calls
 * POST /onesub/purchase/validate, which is the authoritative record-creation
 * path. The webhook handler therefore acknowledges without creating a record.
 */
export function decodeGoogleOneTimeProductNotification(payload: GoogleNotificationPayload) {
  const data = parseNotification(payload);
  return data ? readProduct(data) : null;
}

function readProduct(
  notification: GoogleDeveloperNotification,
): GoogleOneTimeProductNotification | null {
  if (!notification.oneTimeProductNotification) return null;
  const { notificationType, purchaseToken, sku } = notification.oneTimeProductNotification;
  if (notificationType !== 1 && notificationType !== 2) {
    log.warn('[onesub/google] Unknown oneTimeProductNotification type', {
      notificationType,
      productId: sku,
      packageName: notification.packageName,
    });
    return null;
  }
  return { notificationType, purchaseToken, sku, packageName: notification.packageName };
}

/**
 * Determine if a Google RTDN notification type represents an active subscription
 * inside the paid window (excludes grace period — that's a separate state now).
 */
export function isGoogleActiveNotification(notificationType: GoogleNotificationType): boolean {
  return (
    notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_PURCHASED ||
    notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_RENEWED ||
    notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_RECOVERED ||
    notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_RESTARTED
  );
}

export function isGoogleCanceledNotification(notificationType: GoogleNotificationType): boolean {
  return (
    notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_CANCELED ||
    notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_REVOKED
  );
}

/** A refund or chargeback revoked the subscription — final, whatever its time. */
export function isGoogleRevokedNotification(notificationType: GoogleNotificationType): boolean {
  return notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_REVOKED;
}

export function isGoogleExpiredNotification(notificationType: GoogleNotificationType): boolean {
  return notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_EXPIRED;
}

/**
 * Subscription is in the store-granted grace period — payment failed but the
 * user retains access while Google retries. Maps to SUBSCRIPTION_STATUS.GRACE_PERIOD.
 */
export function isGoogleGracePeriodNotification(notificationType: GoogleNotificationType): boolean {
  return notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_IN_GRACE_PERIOD;
}

/**
 * Subscription is on hold — grace period ended, retry continuing, entitlement
 * REVOKED. Maps to SUBSCRIPTION_STATUS.ON_HOLD.
 */
export function isGoogleOnHoldNotification(notificationType: GoogleNotificationType): boolean {
  return notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_ON_HOLD;
}

/**
 * User-voluntary pause — entitlement REVOKED until autoResumeTime or manual
 * resume. Maps to SUBSCRIPTION_STATUS.PAUSED.
 */
export function isGooglePausedNotification(notificationType: GoogleNotificationType): boolean {
  return notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_PAUSED;
}

/**
 * User agreed to a developer-initiated price change. The new price applies
 * on the next renewal. Subscription remains active in the meantime.
 */
export function isGooglePriceChangeConfirmedNotification(notificationType: GoogleNotificationType): boolean {
  return notificationType === GOOGLE_NOTIFICATION_TYPE.SUBSCRIPTION_PRICE_CHANGE_CONFIRMED;
}
