/**
 * Apple App Store provider. Implementation lives under `./apple/`; this module
 * re-exports the public surface so importers keep one stable path.
 */
export { assertIssuerCanSign, clearAppleCertCache, decodeJws } from './apple/jws.js';
export {
  validateAppleReceipt,
  validateAppleConsumableReceipt,
  decodeAppleNotification,
} from './apple/receipts.js';
export type { AppleProductResult } from './apple/receipts.js';
export { __testing } from './apple/api-jwt.js';
export {
  sendAppleConsumptionResponse,
  fetchAppleSubscriptionStatus,
  fetchAppleTransactionHistory,
} from './apple/server-api.js';
export type { AppleTransactionRecord } from './apple/server-api.js';
export { signApplePromotionalOffer } from './apple/offers.js';
export type { AppleOfferSignatureInput, AppleOfferSignatureResult } from './apple/offers.js';
