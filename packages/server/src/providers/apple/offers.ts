/**
 * Server-side signatures for Apple Promotional Offers.
 */
import { createSign, randomUUID } from 'node:crypto';
import type { AppleConfig } from './transaction.js';

// ───────────────────────────────────────────────────────────────────────────
// Apple Promotional Offer — server-side signature
// ───────────────────────────────────────────────────────────────────────────

/**
 * Input for signing an Apple Promotional Offer payload.
 * https://developer.apple.com/documentation/storekit/generating-a-signature-for-promotional-offers
 */
export interface AppleOfferSignatureInput {
  /** App Bundle ID (e.g. com.example.app) */
  bundleId: string;
  /** The product ID of the subscription being offered */
  productId: string;
  /** The promotional offer ID defined in App Store Connect */
  offerId: string;
  /** A unique UUID generated per request (the nonce) */
  applicationUsername: string;
}

/**
 * Result returned to the client so StoreKit can verify the offer.
 */
export interface AppleOfferSignatureResult {
  keyId: string;
  nonce: string;
  timestamp: number;
  signature: string;
}

/**
 * Sign an Apple Promotional Offer payload with ES256 (ECDSA P-256).
 *
 * The message to sign is:
 *   appBundleId + '⁣' + keyIdentifier + '⁣' + productIdentifier + '⁣'
 *   + offerIdentifier + '⁣' + applicationUsername + '⁣'
 *   + nonce (lowercase) + '⁣' + timestamp (ms, string)
 *
 * Requires `config.offerKeyId` and `config.offerPrivateKey` (PEM ES256 key from
 * App Store Connect → Subscriptions → Promotional Offers → Keys).
 *
 * Throws if the required keys are not configured.
 */
export async function signApplePromotionalOffer(
  input: AppleOfferSignatureInput,
  config: AppleConfig,
): Promise<AppleOfferSignatureResult> {
  const { offerKeyId, offerPrivateKey } = config as AppleConfig & { offerKeyId?: string; offerPrivateKey?: string };
  if (!offerKeyId || !offerPrivateKey) {
    throw new Error('[onesub/apple] Promotional Offer signing requires config.apple.offerKeyId and config.apple.offerPrivateKey');
  }

  const nonce = randomUUID().toLowerCase();
  const timestamp = Date.now();
  const separator = '⁣';

  const message = [
    input.bundleId,
    offerKeyId,
    input.productId,
    input.offerId,
    input.applicationUsername,
    nonce,
    String(timestamp),
  ].join(separator);

  if (!offerPrivateKey.includes('BEGIN') || !offerPrivateKey.includes('END')) {
    throw new Error('[onesub/apple] offerPrivateKey does not appear to be PEM-encoded');
  }

  let signatureBuffer: Buffer;
  try {
    const sign = createSign('SHA256');
    sign.update(message);
    sign.end();
    signatureBuffer = sign.sign(offerPrivateKey);
  } catch (err) {
    throw new Error(`[onesub/apple] Failed to sign promotional offer — check that offerPrivateKey is a valid ES256 PEM key: ${(err as Error).message}`);
  }
  const signature = signatureBuffer.toString('base64');

  return { keyId: offerKeyId, nonce, timestamp, signature };
}
