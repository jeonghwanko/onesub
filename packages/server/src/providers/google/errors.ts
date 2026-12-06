/**
 * Google Play error classes and how failures map to rejection vs. outage.
 */
import type { OneSubServerConfig } from '@onesub/shared';
import { ProviderUnavailableError } from '../errors.js';

export type GoogleConfig = NonNullable<OneSubServerConfig['google']>;

/** A non-2xx Play Developer API response, keeping the status for classification. */
export class GooglePlayHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GooglePlayHttpError';
  }
}

/**
 * A non-2xx from the OAuth token endpoint: our credentials, never the receipt.
 * Kept apart from GooglePlayHttpError because its 400 (`invalid_grant` — a
 * rotated or deleted key, clock skew) would otherwise read as "token rejected".
 */
export class GoogleTokenError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GoogleTokenError';
  }
}

/**
 * Statuses where Play has looked at the token and said no: malformed (400),
 * unknown (404), or no longer valid (410). Everything else — 5xx, 429, our own
 * credentials refused (401/403), a timeout, a failed token exchange — is Play
 * being unable to answer, and must not be reported as a rejected receipt.
 */
export const GOOGLE_RECEIPT_REJECTED_STATUSES = new Set([400, 404, 410]);

export function isGoogleReceiptRejection(err: unknown): boolean {
  return err instanceof GooglePlayHttpError && GOOGLE_RECEIPT_REJECTED_STATUSES.has(err.status);
}

/**
 * Play could not answer. Transient for an outage — 5xx, 429, a network failure
 * or timeout. Not for our own credentials being refused (401/403, a failed token
 * exchange) or a key that cannot sign: those need an operator, not a retry.
 */
export function googleUnavailable(err: unknown): ProviderUnavailableError {
  const e = err as { name?: unknown; code?: unknown } | null;
  const transient = err instanceof GooglePlayHttpError || err instanceof GoogleTokenError
    ? err.status >= 500 || err.status === 429
    : err instanceof TypeError ||
      e?.name === 'AbortError' ||
      e?.name === 'TimeoutError' ||
      (typeof e?.code === 'string' && /^E[A-Z]+$/.test(e.code) && !e.code.startsWith('ERR_'));
  return new ProviderUnavailableError('google', 'Google Play API unavailable', { cause: err, transient });
}
