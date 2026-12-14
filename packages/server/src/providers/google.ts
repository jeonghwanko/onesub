/**
 * Google Play provider. Implementation lives under `./google/`; this module
 * re-exports the public surface so importers keep one stable path.
 */
export type { GoogleOneTimeProductNotification } from './google/types.js';
export {
  performGoogleAction,
  acknowledgeGoogleSubscription,
  acknowledgeGoogleProduct,
  consumeGoogleProductReceipt,
} from './google/api.js';
export {
  validateGoogleReceipt,
  validateGoogleReceiptOrThrow,
  validateGoogleProductReceipt,
} from './google/receipts.js';
export type { GoogleProductResult } from './google/receipts.js';
export {
  decodeGoogleEvent,
  decodeGoogleNotification,
  decodeGoogleVoidedNotification,
  decodeGoogleOneTimeProductNotification,
  isGoogleActiveNotification,
  isGoogleCanceledNotification,
  isGoogleRevokedNotification,
  isGoogleExpiredNotification,
  isGoogleGracePeriodNotification,
  isGoogleOnHoldNotification,
  isGooglePausedNotification,
  isGooglePriceChangeConfirmedNotification,
} from './google/notifications.js';
export type { GoogleVoidedNotification } from './google/notifications.js';
