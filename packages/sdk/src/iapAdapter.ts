import type { buildRequestPurchaseArgs, SubscriptionProductForRequest } from './iapRequest.js';

export interface IapEventSubscription {
  remove(): void;
}

/**
 * The fields OneSub reads from a react-native-iap `Purchase`.
 *
 * Deliberately structural and partial rather than imported: react-native-iap is
 * an optional peer that is not installed when the SDK builds, and field
 * availability differs across v15 minors and platforms. Every field is optional
 * and read defensively (`extractReceiptToken`, `extractTransactionId`,
 * `isSubscriptionEvent`). The object OneSub hands back to `finishTransaction` is
 * always the one the store delivered, never one built from this shape.
 */
export interface IapPurchase {
  productId?: string;
  /** StoreKit transaction id on iOS; v15 / OpenIAP also surface it on Android. */
  transactionId?: string | null;
  /** Newer OpenIAP alias for the transaction id. */
  id?: string;
  /** Legacy Android order id. */
  orderId?: string;
  /** Unified v15 receipt token (Google purchase token / StoreKit JWS). */
  purchaseToken?: string | null;
  /** Pre-v15 receipt field, still emitted by some builds. */
  transactionReceipt?: string;
  /** `'subs' | 'inapp'` on v15; legacy sandbox variants differ, so not narrowed. */
  productType?: unknown;
}

/** The fields OneSub reads from a react-native-iap purchase error. */
export interface IapPurchaseError {
  /** Native error code; legacy `E_*` and v15 normalized forms both occur. */
  code?: unknown;
  message?: string;
}

/**
 * The fields OneSub reads from a fetched store product: only that it exists,
 * plus the Android offer tokens a subscription purchase request needs.
 */
export interface IapProduct extends SubscriptionProductForRequest {
  id?: string;
}

/**
 * Runtime surface OneSub consumes from the optional react-native-iap peer.
 *
 * Generic over the store's purchase type `P`. `finishTransaction` must be given
 * the store's own purchase object back, so it takes `P`, not the partial
 * `IapPurchase` — a partial shape is not assignable to the real `Purchase`, and
 * the real `finishTransaction` would reject it. Inside the SDK `P` stays
 * `IapPurchase`: the purchase passed back is always the one a listener or
 * `getAvailablePurchases` produced.
 *
 * The CI-only peer contract (`type-tests/react-native-iap-contract.ts`) assigns
 * the real v15 module to `ReactNativeIapAdapter<Purchase>` for both ends of the
 * supported range. That checks the method shapes, and through the `P extends
 * IapPurchase` constraint it also checks that every field OneSub reads exists
 * on the real `Purchase` with a compatible type.
 */
export interface ReactNativeIapAdapter<P extends IapPurchase = IapPurchase> {
  initConnection(): Promise<boolean | void>;
  endConnection?(): Promise<unknown>;
  purchaseUpdatedListener(listener: (purchase: P) => void): IapEventSubscription;
  purchaseErrorListener(listener: (error: IapPurchaseError) => void): IapEventSubscription;
  fetchProducts(options: { skus: string[]; type: 'in-app' | 'subs' }): Promise<IapProduct[] | null>;
  requestPurchase(options: ReturnType<typeof buildRequestPurchaseArgs>): Promise<unknown>;
  getAvailablePurchases(): Promise<P[]>;
  finishTransaction(options: { purchase: P; isConsumable: boolean }): Promise<unknown>;
}
