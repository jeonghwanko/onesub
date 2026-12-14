/**
 * Unit tests for Apple and Google product receipt validators.
 * Covers: validateAppleConsumableReceipt, validateGoogleProductReceipt
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { generateKeyPairSync } from 'crypto';
import {
  decodeAppleNotification,
  validateAppleConsumableReceipt,
  validateAppleReceipt,
} from '../providers/apple.js';
import {
  validateGoogleProductReceipt,
  validateGoogleReceipt,
  validateGoogleReceiptOrThrow,
  performGoogleAction,
  acknowledgeGoogleSubscription,
  acknowledgeGoogleProduct,
} from '../providers/google.js';
import { ProviderUnavailableError } from '../providers/errors.js';
import { urlHost } from './test-utils.js';

// ── Apple helpers ──────────────────────────────────────────────────────────

/**
 * Build a minimal JWS token whose payload is the given object.
 * With skipJwsVerification=true, decodeJwt() only base64url-decodes the payload.
 */
function makeJws(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.fakesig`;
}

const APPLE_CONFIG = { bundleId: 'com.example.app', skipJwsVerification: true as const };
const EMPTY_APP_ACCOUNT_TOKEN = '00000000-0000-0000-0000-000000000000';
const NEAR_EMPTY_APP_ACCOUNT_TOKEN = '00000000-0000-0000-0000-000000000001';
const REAL_APP_ACCOUNT_TOKEN = '123e4567-e89b-12d3-a456-426614174000';

function validApplePayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    bundleId: 'com.example.app',
    type: 'Consumable',
    productId: 'credits_100',
    transactionId: 'txn_apple_001',
    originalTransactionId: 'orig_apple_001',
    purchaseDate: Date.now(),
    ...overrides,
  };
}

function validAppleSubscriptionPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    bundleId: 'com.example.app',
    type: 'Auto-Renewable Subscription',
    productId: 'pro_monthly',
    transactionId: 'txn_apple_subscription_001',
    originalTransactionId: 'orig_apple_subscription_001',
    purchaseDate: Date.now(),
    expiresDate: Date.now() + 30 * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

// ── Google helpers ──────────────────────────────────────────────────────────

let testPrivateKey: string;

beforeAll(() => {
  // Generate a real RSA key pair once — needed for the JWT assertion in getAccessToken().
  // 2048-bit (CodeQL minimum); generated once per suite so test-time cost is negligible.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  testPrivateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
});

beforeEach(() => {
  vi.restoreAllMocks();
});

/**
 * Create a fresh Google config with a unique client_email per call.
 * The module-level token cache in google.ts is keyed by the full JSON string,
 * so varying the email ensures each test starts with a cold cache.
 */
function makeGoogleConfig() {
  return {
    packageName: 'com.example.app',
    serviceAccountKey: JSON.stringify({
      client_email: `test-${Math.random()}@test.iam.gserviceaccount.com`,
      private_key: testPrivateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
  };
}

type MockProductPurchase = {
  purchaseState?: number;
  consumptionState?: number;
  purchaseTimeMillis?: string;
  orderId?: string;
};

/**
 * Mock global fetch with URL-based routing:
 * - oauth2.googleapis.com → returns a fake access token
 * - androidpublisher.googleapis.com → returns the given product purchase object
 */
function mockGoogleFetch(productPurchase: MockProductPurchase) {
  vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
    const host = urlHost(url);
    if (host === 'oauth2.googleapis.com') {
      return {
        ok: true,
        json: async () => ({ access_token: 'test_access_token', expires_in: 3600 }),
        text: async () => '',
      } as Response;
    }
    if (host === 'androidpublisher.googleapis.com') {
      return {
        ok: true,
        json: async () => productPurchase,
        text: async () => JSON.stringify(productPurchase),
      } as Response;
    }
    throw new Error(`[test] Unexpected fetch URL: ${String(url)}`);
  });
}

// ============================================================================
// validateAppleReceipt
// ============================================================================

describe('validateAppleReceipt — appAccountToken normalization', () => {
  it('treats Guid.Empty as an absent account token', async () => {
    const jws = makeJws(validAppleSubscriptionPayload({
      appAccountToken: EMPTY_APP_ACCOUNT_TOKEN,
    }));

    const result = await validateAppleReceipt(jws, APPLE_CONFIG);

    expect(result).not.toBeNull();
    expect(result?.boundAccountId).toBeUndefined();
  });

  it('preserves a real account token', async () => {
    const jws = makeJws(validAppleSubscriptionPayload({
      appAccountToken: REAL_APP_ACCOUNT_TOKEN,
    }));

    const result = await validateAppleReceipt(jws, APPLE_CONFIG);

    expect(result?.boundAccountId).toBe(REAL_APP_ACCOUNT_TOKEN);
  });

  it('preserves a near-empty UUID as a real account token', async () => {
    const jws = makeJws(validAppleSubscriptionPayload({
      appAccountToken: NEAR_EMPTY_APP_ACCOUNT_TOKEN,
    }));

    const result = await validateAppleReceipt(jws, APPLE_CONFIG);

    expect(result?.boundAccountId).toBe(NEAR_EMPTY_APP_ACCOUNT_TOKEN);
  });
});

// ============================================================================
// validateAppleConsumableReceipt
// ============================================================================

describe('validateAppleConsumableReceipt', () => {
  it('returns null when bundleId is missing in receipt', async () => {
    const jws = makeJws(validApplePayload({ bundleId: undefined }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).toBeNull();
  });

  it('returns null when bundleId mismatches config', async () => {
    const jws = makeJws(validApplePayload({ bundleId: 'com.attacker.app' }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).toBeNull();
  });

  it('returns null for Auto-Renewable Subscription type (not a consumable)', async () => {
    const jws = makeJws(validApplePayload({ type: 'Auto-Renewable Subscription' }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).toBeNull();
  });

  it('returns null for NonRenewingSubscription type', async () => {
    const jws = makeJws(validApplePayload({ type: 'Non-Renewing Subscription' }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).toBeNull();
  });

  it('returns null when the purchase is revoked (refunded)', async () => {
    const jws = makeJws(validApplePayload({ revocationDate: Date.now() - 1000 }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).toBeNull();
  });

  it('returns null when receipt is older than 72 hours', async () => {
    const jws = makeJws(validApplePayload({ purchaseDate: Date.now() - 73 * 60 * 60 * 1000 }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).toBeNull();
  });

  it('accepts a receipt that is exactly 71 hours old', async () => {
    const jws = makeJws(validApplePayload({ purchaseDate: Date.now() - 71 * 60 * 60 * 1000 }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG)).not.toBeNull();
  });

  it('returns null when expectedProductId mismatches receipt', async () => {
    const jws = makeJws(validApplePayload({ productId: 'credits_200' }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG, 'credits_100')).toBeNull();
  });

  it('validates productId when expectedProductId matches', async () => {
    const jws = makeJws(validApplePayload({ productId: 'credits_100' }));
    expect(await validateAppleConsumableReceipt(jws, APPLE_CONFIG, 'credits_100')).not.toBeNull();
  });

  it('returns null when JWS is malformed', async () => {
    expect(await validateAppleConsumableReceipt('not.a.valid.jws.format', APPLE_CONFIG)).toBeNull();
  });

  it('returns valid result with correct fields for a Consumable purchase', async () => {
    const now = Date.now();
    const jws = makeJws(validApplePayload({
      transactionId: 'txn_abc',
      originalTransactionId: 'orig_abc',
      purchaseDate: now,
    }));
    const result = await validateAppleConsumableReceipt(jws, APPLE_CONFIG);
    expect(result).not.toBeNull();
    expect(result?.transactionId).toBe('txn_abc');
    expect(result?.productId).toBe('credits_100');
    expect(result?.purchasedAt).toBe(new Date(now).toISOString());
  });

  it('uses transactionId (not originalTransactionId) for consumables', async () => {
    const jws = makeJws(validApplePayload({
      transactionId: 'per_tx_id',
      originalTransactionId: 'shared_orig_id',
    }));
    const result = await validateAppleConsumableReceipt(jws, APPLE_CONFIG);
    // per-transaction ID must be used — originalTransactionId is shared across re-purchases
    expect(result?.transactionId).toBe('per_tx_id');
    expect(result?.transactionId).not.toBe('shared_orig_id');
  });

  it('falls back to originalTransactionId when transactionId is absent', async () => {
    const jws = makeJws(validApplePayload({
      transactionId: undefined,
      originalTransactionId: 'orig_only',
    }));
    const result = await validateAppleConsumableReceipt(jws, APPLE_CONFIG);
    expect(result?.transactionId).toBe('orig_only');
  });

  it('accepts Non-Consumable type', async () => {
    const jws = makeJws(validApplePayload({ type: 'Non-Consumable', productId: 'premium_unlock' }));
    const result = await validateAppleConsumableReceipt(jws, APPLE_CONFIG);
    expect(result).not.toBeNull();
  });

  it('treats a Guid.Empty appAccountToken as absent', async () => {
    const jws = makeJws(validApplePayload({ appAccountToken: EMPTY_APP_ACCOUNT_TOKEN }));

    const result = await validateAppleConsumableReceipt(jws, APPLE_CONFIG);

    expect(result?.appAccountToken).toBeUndefined();
  });

  it('preserves a real appAccountToken', async () => {
    const jws = makeJws(validApplePayload({ appAccountToken: REAL_APP_ACCOUNT_TOKEN }));

    const result = await validateAppleConsumableReceipt(jws, APPLE_CONFIG);

    expect(result?.appAccountToken).toBe(REAL_APP_ACCOUNT_TOKEN);
  });
});

// ============================================================================
// decodeAppleNotification
// ============================================================================

describe('decodeAppleNotification — appAccountToken normalization', () => {
  function notificationWithToken(appAccountToken: string) {
    return {
      notificationType: 'DID_RENEW',
      data: {
        signedTransactionInfo: makeJws(validAppleSubscriptionPayload({ appAccountToken })),
        signedRenewalInfo: makeJws({ autoRenewStatus: 1 }),
      },
    };
  }

  it('treats Guid.Empty as an absent account token', async () => {
    const result = await decodeAppleNotification(
      notificationWithToken(EMPTY_APP_ACCOUNT_TOKEN),
      true,
    );

    expect(result?.appAccountToken).toBeNull();
  });

  it('preserves a real account token', async () => {
    const result = await decodeAppleNotification(
      notificationWithToken(REAL_APP_ACCOUNT_TOKEN),
      true,
    );

    expect(result?.appAccountToken).toBe(REAL_APP_ACCOUNT_TOKEN);
  });
});

// ============================================================================
// validateGoogleProductReceipt
// ============================================================================

describe('validateGoogleProductReceipt', () => {
  it('returns null when serviceAccountKey is not provided', async () => {
    const result = await validateGoogleProductReceipt(
      'some_token',
      'credits_100',
      { packageName: 'com.example.app' },
    );
    expect(result).toBeNull();
  });

  it('returns null when purchaseState is 1 (canceled)', async () => {
    mockGoogleFetch({ purchaseState: 1, orderId: 'GPA.canceled' });
    const result = await validateGoogleProductReceipt(
      'token_canceled',
      'credits_100',
      makeGoogleConfig(),
    );
    expect(result).toBeNull();
  });

  it('returns null when purchaseState is 2 (pending)', async () => {
    mockGoogleFetch({ purchaseState: 2, orderId: 'GPA.pending' });
    const result = await validateGoogleProductReceipt(
      'token_pending',
      'credits_100',
      makeGoogleConfig(),
    );
    expect(result).toBeNull();
  });

  // onesub consumes a consumable as soon as it validates it, so a consumed token
  // is what every *legitimate* second look at an already-recorded purchase looks
  // like — a restore, a re-surfaced pending order, a retry after a dropped
  // response. Returning null here made the route answer all of those with an
  // authoritative "receipt rejected", which the client treats as final: it stops
  // retrying and never confirms, losing a purchase onesub had already recorded.
  // The provider now reports the fact; only the route can tell replay from
  // restore, because only the route can look for the recorded purchase.
  it('reports an already-consumed consumable instead of rejecting it', async () => {
    mockGoogleFetch({
      purchaseState: 0,
      consumptionState: 1,
      purchaseTimeMillis: String(Date.now()),
      orderId: 'GPA.already_consumed',
    });
    const result = await validateGoogleProductReceipt(
      'token_consumed',
      'credits_100',
      makeGoogleConfig(),
      'consumable',
    );
    expect(result).not.toBeNull();
    expect(result?.transactionId).toBe('GPA.already_consumed');
    expect(result?.alreadyConsumed).toBe(true);
  });

  it('does not flag a fresh consumable as already consumed', async () => {
    mockGoogleFetch({
      purchaseState: 0,
      consumptionState: 0,
      purchaseTimeMillis: String(Date.now()),
      orderId: 'GPA.fresh',
    });
    const result = await validateGoogleProductReceipt(
      'token_fresh',
      'credits_100',
      makeGoogleConfig(),
      'consumable',
    );
    expect(result?.alreadyConsumed).toBe(false);
  });

  // purchaseState and receipt age are still hard failures — only the
  // consumption check moved to the route.
  it('still rejects a canceled purchase even though consumption no longer blocks', async () => {
    mockGoogleFetch({
      purchaseState: 1,
      consumptionState: 1,
      purchaseTimeMillis: String(Date.now()),
      orderId: 'GPA.canceled_consumed',
    });
    const result = await validateGoogleProductReceipt(
      'token_canceled_consumed',
      'credits_100',
      makeGoogleConfig(),
      'consumable',
    );
    expect(result).toBeNull();
  });

  it('does NOT block non-consumable when consumptionState is 1', async () => {
    // Non-consumables may have consumptionState=1 after acknowledgement — this is normal
    mockGoogleFetch({
      purchaseState: 0,
      consumptionState: 1,
      purchaseTimeMillis: String(Date.now()),
      orderId: 'GPA.nc_acknowledged',
    });
    const result = await validateGoogleProductReceipt(
      'token_nc',
      'premium_unlock',
      makeGoogleConfig(),
      'non_consumable',
    );
    expect(result).not.toBeNull();
    expect(result?.transactionId).toBe('GPA.nc_acknowledged');
  });

  it('returns null when receipt is older than 72 hours', async () => {
    const oldMs = String(Date.now() - 73 * 60 * 60 * 1000);
    mockGoogleFetch({
      purchaseState: 0,
      purchaseTimeMillis: oldMs,
      orderId: 'GPA.old',
    });
    const result = await validateGoogleProductReceipt(
      'token_old',
      'credits_100',
      makeGoogleConfig(),
    );
    expect(result).toBeNull();
  });

  it('accepts a receipt that is exactly 71 hours old', async () => {
    const recentMs = String(Date.now() - 71 * 60 * 60 * 1000);
    mockGoogleFetch({
      purchaseState: 0,
      consumptionState: 0,
      purchaseTimeMillis: recentMs,
      orderId: 'GPA.recent',
    });
    const result = await validateGoogleProductReceipt(
      'token_recent',
      'credits_100',
      makeGoogleConfig(),
      'consumable',
    );
    expect(result).not.toBeNull();
  });

  it('returns null when orderId is missing', async () => {
    mockGoogleFetch({
      purchaseState: 0,
      purchaseTimeMillis: String(Date.now()),
      // orderId absent
    });
    const result = await validateGoogleProductReceipt(
      'token_no_order',
      'credits_100',
      makeGoogleConfig(),
    );
    expect(result).toBeNull();
  });

  it('returns valid result with orderId as transactionId on success', async () => {
    const now = Date.now();
    mockGoogleFetch({
      purchaseState: 0,
      consumptionState: 0,
      purchaseTimeMillis: String(now),
      orderId: 'GPA.valid_order_123',
    });
    const result = await validateGoogleProductReceipt(
      'token_valid',
      'credits_100',
      makeGoogleConfig(),
      'consumable',
    );
    expect(result).not.toBeNull();
    expect(result?.transactionId).toBe('GPA.valid_order_123');
    expect(result?.purchasedAt).toBe(new Date(now).toISOString());
  });

  it('returns null when Play API returns an error response', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (urlHost(url) === 'oauth2.googleapis.com') {
        return {
          ok: true,
          json: async () => ({ access_token: 'tok', expires_in: 3600 }),
          text: async () => '',
        } as Response;
      }
      return { ok: false, status: 404, text: async () => 'Not Found', json: async () => ({}) } as Response;
    });

    const result = await validateGoogleProductReceipt(
      'token_bad',
      'credits_100',
      makeGoogleConfig(),
    );
    expect(result).toBeNull();
  });

  it.each([500, 503, 429, 401])(
    'throws ProviderUnavailableError (not null) when Play API answers %i',
    async (status) => {
      vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
        if (urlHost(url) === 'oauth2.googleapis.com') {
          return {
            ok: true,
            json: async () => ({ access_token: 'tok', expires_in: 3600 }),
            text: async () => '',
          } as Response;
        }
        return { ok: false, status, text: async () => 'boom', json: async () => ({}) } as Response;
      });

      await expect(
        validateGoogleProductReceipt('token_x', 'credits_100', makeGoogleConfig()),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      await expect(
        validateGoogleReceiptOrThrow('token_x', 'pro_monthly', makeGoogleConfig()),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      // The exported function keeps its 0.27 contract for hosts that call it directly.
      await expect(validateGoogleReceipt('token_x', 'pro_monthly', makeGoogleConfig())).resolves.toBeNull();
    },
  );

  it('throws ProviderUnavailableError when the network call itself fails', async () => {
    vi.spyOn(global, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    await expect(
      validateGoogleProductReceipt('token_x', 'credits_100', makeGoogleConfig()),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

// ============================================================================
// acknowledgeGoogleSubscription / acknowledgeGoogleProduct
// ============================================================================

describe('acknowledgeGoogleSubscription', () => {
  it('POSTs to subscriptions/:acknowledge with empty body', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body });
      if (urlHost(url) === 'oauth2.googleapis.com') {
        return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }), text: async () => '' } as Response;
      }
      return { ok: true, json: async () => ({}), text: async () => '' } as Response;
    });

    await acknowledgeGoogleSubscription('purchase_token_xyz', 'pro_monthly', makeGoogleConfig());

    const ackCall = calls.find((c) => c.url.includes(':acknowledge'));
    expect(ackCall).toBeDefined();
    expect(ackCall?.url).toContain('/purchases/subscriptions/pro_monthly/tokens/purchase_token_xyz:acknowledge');
    expect(ackCall?.method).toBe('POST');
    expect(ackCall?.body).toBe('{}');
  });

  it('does not throw when Play API returns an error (fire-and-forget)', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (urlHost(url) === 'oauth2.googleapis.com') {
        return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }), text: async () => '' } as Response;
      }
      return { ok: false, status: 500, json: async () => ({}), text: async () => 'oops' } as Response;
    });

    await expect(
      acknowledgeGoogleSubscription('tok', 'pro_monthly', makeGoogleConfig()),
    ).resolves.toBeUndefined();
  });

  it('skips when serviceAccountKey is missing', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch');
    await acknowledgeGoogleSubscription('tok', 'pro', { packageName: 'com.example.app' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('skips when mockMode is true', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch');
    await acknowledgeGoogleSubscription('tok', 'pro', { ...makeGoogleConfig(), mockMode: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Google consumption recovery', () => {
  it.each([0, 1])('checks consumption state %i after a rejected retry', async (consumptionState) => {
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (urlHost(url) === 'oauth2.googleapis.com') {
        return Response.json({ access_token: 'tok', expires_in: 3600 });
      }
      return String(url).endsWith(':consume')
        ? new Response(null, { status: 400 })
        : Response.json({ consumptionState });
    });
    expect(await performGoogleAction('consume', 'token', 'coins', makeGoogleConfig()))
      .toBe(consumptionState === 1);
  });
});

describe('acknowledgeGoogleProduct', () => {
  it('POSTs to products/:acknowledge with empty body', async () => {
    const calls: { url: string }[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      calls.push({ url: String(url) });
      if (urlHost(url) === 'oauth2.googleapis.com') {
        return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }), text: async () => '' } as Response;
      }
      return { ok: true, json: async () => ({}), text: async () => '' } as Response;
    });

    await acknowledgeGoogleProduct('tok_nc', 'premium_unlock', makeGoogleConfig());

    const ackCall = calls.find((c) => c.url.includes(':acknowledge'));
    expect(ackCall?.url).toContain('/purchases/products/premium_unlock/tokens/tok_nc:acknowledge');
  });

  it('skips when serviceAccountKey is missing', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch');
    await acknowledgeGoogleProduct('tok', 'p', { packageName: 'com.example.app' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
