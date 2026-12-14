import { googleJob } from './acknowledgement.js';
import type {
  ValidatePurchaseResponse,
  ValidatePurchaseRequest,
  PurchaseInfo,
  OneSubServerConfig,
} from '@onesub/shared';
import { PURCHASE_TYPE, ONESUB_ERROR_CODE } from '@onesub/shared';
import { purchaseConflict, type PurchaseStore } from '../store.js';
import { getAppRegistry, peekAppleBundleId } from '../apps.js';
import { validateAppleConsumableReceipt } from '../providers/apple.js';
import {
  validateGoogleProductReceipt,
  consumeGoogleProductReceipt,
  acknowledgeGoogleProduct,
} from '../providers/google.js';
import { log } from '../logger.js';
import { bindingMismatch, ValidationFailure } from './validation.js';
import { isOwnershipConflict, isNonConsumableOwnedConflict } from '../errors.js';

export async function purchasesForProduct(
  purchaseStore: PurchaseStore,
  userId: string,
  productId: string,
): Promise<PurchaseInfo[]> {
  if (purchaseStore.getPurchasesForProduct) {
    return purchaseStore.getPurchasesForProduct(userId, productId);
  }
  const all = await purchaseStore.getPurchasesByUserId(userId);
  return all.filter((p) => p.productId === productId);
}

export function createPurchaseService(config: OneSubServerConfig, purchaseStore: PurchaseStore, durable = false) {
  const registry = getAppRegistry(config);
  const claimLocks = new Map<string, Promise<void>>();

  return async function validate(body: ValidatePurchaseRequest): Promise<ValidatePurchaseResponse> {
    let releaseClaim: (() => void) | undefined;
    let releaseProduct: (() => void) | undefined;

    const { platform, receipt, userId, productId, type, appId } = body;

    // An Apple receipt names its own app; a Google purchase token does not, so it
    // relies on appId (or the default app).
    const appHint = {
      appId,
      bundleId: platform === 'apple' ? peekAppleBundleId(receipt) : undefined,
    };
    const appConfig = registry.configFor(appHint);

    try {
      // A cached purchase must not turn an unrecognized app into a valid one.
      const apple = appConfig.apple;
      const google = appConfig.google;
      if (platform === 'apple' && !apple) {
        throw new ValidationFailure(ONESUB_ERROR_CODE.APPLE_CONFIG_MISSING, 'Apple configuration not provided');
      }
      if (platform === 'google' && !google) {
        throw new ValidationFailure(ONESUB_ERROR_CODE.GOOGLE_CONFIG_MISSING, 'Google configuration not provided');
      }
      const matchesProduct = (row: PurchaseInfo) =>
        row.productId === productId && row.type === type && row.platform === platform;

      // Non-consumable idempotent restore. If the user already owns this
      // product, return the *recorded* purchase — with its real transactionId —
      // as a `restored` success instead of a 409 error.
      //
      // Owning a non-consumable IS success. The old behaviour (409 +
      // `purchase: null`) forced the SDK to synthesize a restored result with
      // no transactionId, so downstream consumers that re-entitle off
      // `result.transactionId` (e.g. a host app registering its own pass)
      // received `undefined` and silently failed — the user was charged but
      // never granted. Returning the stored record keeps the receipt chain
      // intact and is safe: ownership was already proven by the prior validated
      // purchase recorded under this userId (same idempotent-restore semantics
      // as the transactionId-match path below).
      //
      // Scoped to this product rather than reading the user's whole purchase
      // history — a consumable-heavy account otherwise paid for every one of
      // its rows on each lifetime-product purchase. Also the answer when a
      // write below loses a race to another copy of this non-consumable.
      const ownedRestore = async (): Promise<ValidatePurchaseResponse | null> => {
        const owned = (await purchasesForProduct(purchaseStore, userId, productId))
          .find(row => row.userId === userId && matchesProduct(row));
        if (!owned) return null;
        const response: ValidatePurchaseResponse = {
          valid: true,
          purchase: { ...owned, userId },
          action: 'restored',
        };
        return response;
      };
      if (type === PURCHASE_TYPE.NON_CONSUMABLE) {
        // Distinct receipts for the same lifetime product share one ownership
        // check at a time. Re-read after waiting, never reuse another response.
        // Ordering is always product then transaction. The store remains the
        // cross-process arbiter and consumables never take this lock.
        releaseProduct = await lockTransaction(claimLocks, JSON.stringify([userId, productId]));
        const restored = await ownedRestore();
        if (restored) return restored;
      }

      // Validate receipt via the appropriate platform-specific product validator.
      // Note: these are separate from the subscription validators — they call
      // purchases.products (not purchases.subscriptions) and apply product-specific
      // security checks (type validation, consumptionState, receipt age).
      let transactionId: string | null = null;
      let purchasedAt: string = new Date().toISOString();
      // Account binding token baked into the receipt at purchase time (Apple
      // appAccountToken / Google obfuscatedExternalAccountId). Null when the
      // client didn't set one (legacy purchases / apps not yet on the bound SDK).
      let boundAccountId: string | null = null;
      // Google says this token was already consumed. Only meaningful once we know
      // whether we have a record of it — see the replay guard before the INSERT.
      let alreadyConsumed = false;

      if (platform === 'apple') {
        const result = await validateAppleConsumableReceipt(receipt, apple!, productId);
        if (result) {
          transactionId = result.transactionId;
          purchasedAt = result.purchasedAt;
          boundAccountId = result.appAccountToken ?? null;
        }
      } else {
        const result = await validateGoogleProductReceipt(
          receipt,
          productId,
          google!,
          type === PURCHASE_TYPE.CONSUMABLE ? 'consumable' : 'non_consumable',
        );
        if (result) {
          transactionId = result.transactionId;
          purchasedAt = result.purchasedAt;
          boundAccountId = result.obfuscatedExternalAccountId ?? null;
          alreadyConsumed = result.alreadyConsumed === true;
        }
      }

      if (!transactionId) {
        throw new ValidationFailure(ONESUB_ERROR_CODE.RECEIPT_VALIDATION_FAILED, 'Receipt validation failed');
      }

      // Account-binding guard (payment-bypass defense). If the receipt carries an
      // appAccountToken (a stable account id the client baked in at purchase time),
      // the purchase may ONLY be attributed to a matching userId. This blocks the
      // core exploit: a leaked/valid JWS being SAVED or REASSIGNED to an
      // attacker-chosen userId (both the fresh-save and reassign paths below trust
      // the request-body userId otherwise). Backward-compatible: purchases made
      // before the client set appAccountToken have no token → guard is skipped and
      // current behaviour (incl. reinstall reassignment) is unchanged.
      // Apple compares case-insensitively (appAccountToken is normalized to a
      // lowercase UUID in the signed transaction, so a host passing the same
      // UUID uppercased must not be rejected). Google ids are verbatim — a
      // case-insensitive compare would let a case-flipped userId through on
      // hosts with case-sensitive ids (e.g. Firebase UIDs).
      if (bindingMismatch(body, boundAccountId)) {
        log.warn('[onesub/purchase] account binding mismatch — token does not match userId', {
          transactionId,
          userId,
        });
        throw new ValidationFailure(ONESUB_ERROR_CODE.TRANSACTION_BELONGS_TO_OTHER_USER, 'TRANSACTION_BELONGS_TO_OTHER_USER');
      }

      // Check if this transactionId has been seen before.
      // - Same userId → idempotent restore (e.g. network retry)
      // - Different userId + non_consumable → reassign (device reinstall)
      // - Different userId + consumable → reject (receipts can't be reused)
      // - No existing row → fresh purchase, INSERT below
      // Two concurrent copies of one request would otherwise both read "not
      // recorded" and both answer `new` — a consumable granted twice.
      releaseClaim = await lockTransaction(claimLocks, `${platform}:${transactionId}`);
      const existing = await purchaseStore.getPurchaseByTransactionId(transactionId);

      if (existing) {
        if (!matchesProduct(existing)) {
          throw new ValidationFailure(ONESUB_ERROR_CODE.RECEIPT_VALIDATION_FAILED, 'Purchase metadata mismatch');
        }
        if (existing.userId !== userId) {
          if (type === PURCHASE_TYPE.NON_CONSUMABLE) {
            try {
              if (!await purchaseStore.reassignPurchase(transactionId, userId)) {
                throw new Error('Purchase removed during reassignment');
              }
            } catch (err) {
              if (!isNonConsumableOwnedConflict(err)) throw err;
              const restored = await ownedRestore();
              if (restored) return restored;
              throw err;
            }
            log.info('[onesub/purchase] reassigned transaction to a new user', {
              transactionId,
              fromUserId: existing.userId,
              userId,
            });
          } else {
            throw new ValidationFailure(ONESUB_ERROR_CODE.TRANSACTION_BELONGS_TO_OTHER_USER, 'TRANSACTION_BELONGS_TO_OTHER_USER');
          }
        }
        const response: ValidatePurchaseResponse = {
          valid: true,
          purchase: { ...existing, userId },
          action: 'restored',
        };
        return response;
      }

      // Past the restore path above, so this token has no recorded purchase. A
      // consumable that Google reports as already consumed and that we have no
      // record of was consumed by something that is not us — that is the actual
      // replay signal, and the only case that still deserves a hard rejection.
      // (Before, *every* consumed token landed here as a 422, including the
      // restores handled above.)
      if (alreadyConsumed) {
        log.warn('[onesub/purchase] consumed token with no recorded purchase — possible replay attack', {
          transactionId,
          productId,
          userId,
        });
        throw new ValidationFailure(ONESUB_ERROR_CODE.RECEIPT_VALIDATION_FAILED, 'Receipt validation failed');
      }

      const purchase: PurchaseInfo = {
        userId,
        productId,
        platform,
        type,
        transactionId,
        purchasedAt,
        quantity: 1,
      };

      try {
        let duplicate = false;
        await purchaseStore.savePurchase(purchase, {
          job: durable
            ? googleJob(body, appConfig.google, type === PURCHASE_TYPE.CONSUMABLE ? 'consume' : 'product')
            : undefined,
          onDuplicate: () => { duplicate = true; },
        });
        if (duplicate) {
          // Another process won after our lookup. Return only its recorded grant.
          const recorded = await purchaseStore.getPurchaseByTransactionId(transactionId);
          if (!recorded) throw new Error('Purchase removed during validation');
          if (recorded.userId !== userId) throw purchaseConflict('TRANSACTION_BELONGS_TO_OTHER_USER');
          if (!matchesProduct(recorded)) {
            throw new ValidationFailure(ONESUB_ERROR_CODE.RECEIPT_VALIDATION_FAILED, 'Purchase metadata mismatch');
          }
          return { valid: true, purchase: { ...recorded }, action: 'restored' };
        }
      } catch (err) {
        // The user came to own this non-consumable (another transaction, a
        // concurrent request) after the owned-check at the top of this route.
        if (isNonConsumableOwnedConflict(err)) {
          const restored = await ownedRestore();
          if (restored) return restored;
        }
        // The lookup above found no record, but a concurrent request for the
        // same receipt claimed it for another user before this INSERT landed.
        if (!isOwnershipConflict(err)) throw err;
        log.warn('[onesub/purchase] transaction claimed by another user concurrently', { transactionId, userId });
        throw new ValidationFailure(ONESUB_ERROR_CODE.TRANSACTION_BELONGS_TO_OTHER_USER, 'TRANSACTION_BELONGS_TO_OTHER_USER');
      }

      // Google requires acknowledgement within 3 days of purchase or the
      // transaction is auto-refunded.
      // - Consumables: :consume implicitly acknowledges, so consume is enough.
      // - Non-consumables: must call :acknowledge explicitly.
      // Both must run after savePurchase — if called before, a DB failure would
      // leave the receipt acknowledged/consumed but the entitlement ungranted
      // with no retry path.
      if (!durable && platform === 'google' && appConfig.google) {
        if (type === PURCHASE_TYPE.CONSUMABLE) {
          void consumeGoogleProductReceipt(receipt, productId, appConfig.google);
        } else {
          void acknowledgeGoogleProduct(receipt, productId, appConfig.google);
        }
      }

      const response: ValidatePurchaseResponse = {
        valid: true,
        purchase,
        action: 'new',
      };
      return response;
    } finally {
      releaseClaim?.();
      releaseProduct?.();
    }
  };
}

/**
 * Wait for any request already working on `key`, then hold it until released.
 * Built-in stores also signal duplicate inserts across instances.
 */
export async function lockTransaction(
  locks: Map<string, Promise<void>>,
  key: string,
  maxWaitMs = 30_000,
): Promise<() => void> {
  const prev = locks.get(key);
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = (prev ?? Promise.resolve()).then(() => mine);
  locks.set(key, tail);
  if (prev) {
    // Never wait forever behind a request whose store call hangs: after
    // maxWaitMs, go ahead unserialized, as 0.27 always did.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([prev, new Promise<void>((resolve) => { timer = setTimeout(resolve, maxWaitMs); })]);
    clearTimeout(timer);
  }
  return () => {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  };
}
