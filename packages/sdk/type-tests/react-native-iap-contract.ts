import * as ReactNativeIap from 'react-native-iap';
import type { Purchase } from 'react-native-iap';
import type { ReactNativeIapAdapter } from '../src/iapAdapter.js';

// Compilation is the assertion: each matrix-selected real peer must accept
// every method and request shape OneSub consumes at runtime, and its `Purchase`
// must carry every field OneSub reads (the adapter's `P extends IapPurchase`).
const adapter: ReactNativeIapAdapter<Purchase> = ReactNativeIap;
void adapter;
