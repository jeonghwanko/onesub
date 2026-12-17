/**
 * StoreKit 2 JWS verification: the x5c chain must terminate at a bundled Apple
 * root CA, and the leaf key (memoised per chain) verifies the signature.
 */
import type { importX509 } from 'jose';
import { X509Certificate } from 'node:crypto';
import { APPLE_ROOT_CA_PEMS } from '../apple-root-ca.js';
import { loadJose } from '../../jose.js';
import { log } from '../../logger.js';
import { VerifiedKeyCache } from '../verified-key-cache.js';

export function derBase64ToPem(der: string): string {
  return (
    '-----BEGIN CERTIFICATE-----\n' +
    (der.match(/.{1,64}/g) ?? []).join('\n') +
    '\n-----END CERTIFICATE-----'
  );
}

export const APPLE_ROOT_CERTS = APPLE_ROOT_CA_PEMS.map((pem) => new X509Certificate(pem));

/**
 * BasicConstraints enforcement for certificates acting as ISSUERS in an x5c
 * chain. Without it, any end-entity (leaf) certificate — which Apple issues
 * WITHOUT CA privileges — could be abused to sign a forged "leaf" and splice
 * it into an otherwise signature-valid chain.
 *
 * We enforce `basicConstraints CA=true` via node's `X509Certificate.ca`.
 * The KeyUsage keyCertSign bit is NOT checked because node:crypto does not
 * expose the KeyUsage bit string: `X509Certificate.keyUsage` actually returns
 * the Extended Key Usage OIDs (it reads NID_ext_key_usage), so `.ca` is the
 * only reliably available signal in Node 20/22. `.ca` alone is sufficient to
 * block leaf-as-issuer splicing.
 *
 * The LEAF certificate (index 0) must NOT be passed here — leaves are not
 * CAs and are never issuers.
 *
 * Exported for unit testing.
 */
export function assertIssuerCanSign(cert: Pick<X509Certificate, 'ca'>, index: number): void {
  if (!cert.ca) {
    throw new Error(
      `[onesub/apple] cert[${index}] is used as an issuer but is not a CA (basicConstraints CA=false)`,
    );
  }
}

/** A chain that passed `verifyAppleCertChain`. */
export interface VerifiedAppleChain {
  /** PEM of the leaf certificate whose public key signs the JWS. */
  leafPem: string;
  /**
   * Earliest `validTo` across the chain, as ms-since-epoch. Callers that cache
   * anything derived from this chain must not keep it past this instant, or
   * they would be honouring an expired certificate.
   */
  notAfter: number;
}

/**
 * Validate that the x5c chain from the JWS terminates at one of Apple's
 * bundled root CAs. Each cert in the chain must be signed by the next (or
 * the bundled root), every issuing cert must be a CA (BasicConstraints), and
 * all certs must currently be within their validity window.
 *
 * Returns the leaf certificate PEM and the chain's earliest expiry on success.
 * Throws on any failure.
 */
export function verifyAppleCertChain(x5c: string[]): VerifiedAppleChain {
  if (x5c.length === 0) {
    throw new Error('[onesub/apple] empty x5c');
  }

  const chain = x5c.map((der) => new X509Certificate(derBase64ToPem(der)));
  const now = new Date();
  let notAfter = Infinity;

  // Validity window + leaf→intermediate→... signature chain
  for (let i = 0; i < chain.length; i++) {
    const cert = chain[i];
    const validTo = new Date(cert.validTo).getTime();
    if (new Date(cert.validFrom) > now || validTo < now.getTime()) {
      throw new Error(`[onesub/apple] cert[${i}] outside validity window`);
    }
    // The whole chain is only as valid as its soonest-expiring link.
    //
    // An unparseable `validTo` yields NaN, and every comparison against NaN is
    // false — so the window check above lets it through (pre-existing, and not
    // reachable via a cert node itself parsed and formatted). Guard it here
    // anyway: a chain whose expiry cannot be established reports notAfter 0,
    // which is in the past, so the caller refuses to cache it and re-verifies
    // every time. Accept/reject behaviour is deliberately left unchanged.
    if (Number.isNaN(validTo)) notAfter = 0;
    else if (validTo < notAfter) notAfter = validTo;
    // Every cert above the leaf signs the cert below it → must be a CA.
    if (i >= 1) assertIssuerCanSign(cert, i);
    if (i + 1 < chain.length) {
      if (!cert.checkIssued(chain[i + 1]) || !cert.verify(chain[i + 1].publicKey)) {
        throw new Error(`[onesub/apple] cert[${i}] not signed by cert[${i + 1}]`);
      }
    }
  }

  // Final cert in chain (typically intermediate) must be signed by an Apple root.
  // Accept either (a) explicit signature match or (b) the cert itself being one
  // of our bundled Apple roots (happens when Apple embeds the full chain).
  const top = chain[chain.length - 1];
  const topDer = top.raw.toString('base64');
  const trustsRoot = APPLE_ROOT_CERTS.some((root) => {
    if (root.raw.toString('base64') === topDer) return true;
    // A bundled root acting as the issuer of `top` must itself be a CA
    // (always true for Apple's roots; kept as defense in depth).
    if (!root.ca) return false;
    if (!top.checkIssued(root)) return false;
    try { return top.verify(root.publicKey); } catch { return false; }
  });
  if (!trustsRoot) {
    throw new Error('[onesub/apple] cert chain does not terminate at a trusted Apple root');
  }

  return { leafPem: chain[0].toString(), notAfter };
}

/**
 * Verified x5c chain → imported leaf key. See `verified-key-cache.ts` for why
 * this is process-local rather than going through the pluggable `CacheAdapter`,
 * and for the invariants it maintains.
 *
 * Every receipt validation and every Apple webhook lands in `decodeJws`, and
 * without this each one re-ran the full chain walk (X509 parse per cert, an
 * ECDSA verify per link, plus the root comparison) and re-imported the leaf —
 * all synchronous, all on the event loop, all with the same result for weeks at
 * a time.
 */
export const appleLeafKeys = new VerifiedKeyCache<Awaited<ReturnType<typeof importX509>>>();

/** Test/diagnostic hook — drop every memoised chain verification. */
export function clearAppleCertCache(): void {
  appleLeafKeys.clear();
}

/**
 * Decode and verify a StoreKit 2 signed transaction JWS.
 *
 * 1. Extract the x5c certificate chain from the JWS header.
 * 2. Validate the chain terminates at a bundled Apple Root CA (G3).
 * 3. Use the leaf certificate's public key to verify the JWS signature.
 *
 * skipVerification=true skips all of the above and just decodes the payload
 * (dev/test only).
 */
export async function decodeJws<T>(jws: string, skipVerification = false): Promise<T> {
  const jose = await loadJose();
  if (skipVerification) {
    if (process.env['NODE_ENV'] === 'production') {
      log.warn(
        '[onesub/apple] WARNING: skipJwsVerification is enabled in production. ' +
          'JWS signatures are NOT being verified. This is a security risk.',
      );
    }
    return jose.decodeJwt(jws) as T;
  }

  const header = jose.decodeProtectedHeader(jws) as { x5c?: string[]; alg?: string };
  const x5c = header.x5c;
  if (!x5c || x5c.length === 0) {
    throw new Error('[onesub/apple] JWS header missing x5c certificate chain');
  }

  const alg = header.alg ?? 'ES256';
  // `alg` is part of the cache identity, not just the x5c: it is caller-supplied
  // and decides what the key is imported for, so a chain claiming a different
  // alg must never be served a key imported for another one.
  const key = await appleLeafKeys.resolve([alg, ...x5c], async () => {
    const { leafPem, notAfter } = verifyAppleCertChain(x5c);
    return { key: await jose.importX509(leafPem, alg), notAfter };
  });

  const { payload } = await jose.jwtVerify(jws, key);
  return payload as T;
}
