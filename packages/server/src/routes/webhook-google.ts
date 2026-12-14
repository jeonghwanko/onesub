import { createRemoteJWKSet, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { GoogleNotificationPayload, OneSubServerConfig, SubscriptionInfo } from '@onesub/shared';
import { SUBSCRIPTION_STATUS, ONESUB_ERROR_CODE } from '@onesub/shared';
import type { SubscriptionStore, PurchaseStore } from '../store.js';
import {
  decodeGoogleNotification,
  decodeGoogleEvent,
  validateGoogleReceiptOrThrow,
  acknowledgeGoogleProduct,
  isGoogleActiveNotification,
  isGoogleCanceledNotification,
  isGoogleExpiredNotification,
  isGoogleRevokedNotification,
  isGoogleGracePeriodNotification,
  isGoogleOnHoldNotification,
  isGooglePausedNotification,
  isGooglePriceChangeConfirmedNotification,
} from '../providers/google.js';
import type {
  GoogleVoidedNotification,
  GoogleOneTimeProductNotification,
} from '../providers/google.js';
import { log } from '../logger.js';
import { ProviderUnavailableError } from '../providers/errors.js';
import { isStaleSnapshot, laterStateAsOf } from '../lifecycle.js';
import { getAppRegistry } from '../apps.js';
import { sendError } from '../errors.js';
import type { WebhookEventStore } from '../webhook-events.js';
import { unmarkWebhookEvent } from '../webhook-events.js';
import type { WebhookQueue } from '../webhook-queue.js';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

let googleJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getGoogleJwks(): ReturnType<typeof createRemoteJWKSet> {
  if (!googleJwks) googleJwks = createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  return googleJwks;
}

export async function verifyGooglePushToken(
  req: Request,
  expectedAudience: string,
  expectedServiceAccountEmail?: string,
): Promise<boolean> {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  try {
    const { payload } = await jwtVerify(authHeader.slice('Bearer '.length).trim(), getGoogleJwks(), {
      audience: expectedAudience,
      // Any Google Cloud principal can mint an OIDC token with an arbitrary
      // audience — issuer (and, when configured, the push service-account
      // email) narrows acceptance to real Pub/Sub push auth tokens. Google
      // documents both issuer forms, so accept either.
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
    });
    if (expectedServiceAccountEmail) {
      if (payload['email'] !== expectedServiceAccountEmail || payload['email_verified'] !== true) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Decoded subscription RTDN — inline shape returned by decodeGoogleNotification. */
type DecodedGoogleSubscriptionNotification = NonNullable<ReturnType<typeof decodeGoogleNotification>>;

/**
 * The unit of work handed to the state-mutating processor. Deliberately
 * JSON-serializable (a discriminated union of plain decoded notification
 * objects) so it survives a round-trip through a Redis-backed queue (BullMQ)
 * unchanged.
 */
export type GoogleWebhookWork =
  | { kind: 'voided'; voided: GoogleVoidedNotification }
  | { kind: 'oneTimeProduct'; oneTimeProduct: GoogleOneTimeProductNotification }
  | { kind: 'subscription'; notification: DecodedGoogleSubscriptionNotification };

/** Per-kind log prefixes / error messages, kept identical to the pre-refactor inline handlers. */
const GOOGLE_FAILURE_MESSAGES: Record<GoogleWebhookWork['kind'], { logPrefix: string; message: string }> = {
  voided: {
    logPrefix: '[onesub/webhook/google] voided notification error',
    message: 'Failed to process voided notification',
  },
  oneTimeProduct: {
    logPrefix: '[onesub/webhook/google] oneTimeProduct error',
    message: 'Failed to process oneTimeProduct notification',
  },
  subscription: {
    logPrefix: '[onesub/webhook/google] Error handling notification',
    message: 'Failed to process notification',
  },
};

/**
 * Whether this config serves Google Play at all — top-level `google`, or any
 * entry in `apps[]` with a `google` block.
 *
 * Single source of truth for two decisions that have to agree: whether
 * `createWebhookRouter` mounts `POST /onesub/webhook/google`, and whether
 * `warnIfGoogleWebhookOpen` has anything to warn about. If they disagreed, a
 * deployment would either be warned about a route it does not expose, or expose
 * one nothing warned about.
 */
export function servesGoogle(config: OneSubServerConfig): boolean {
  return getAppRegistry(config).apps.some((app) => !!app.google);
}

/**
 * Startup check for the two conditions that leave `POST /onesub/webhook/google`
 * open. Called once from `createOneSubMiddleware`; warns rather than throws
 * because rejecting would break deployments that front the route with their own
 * Pub/Sub verification.
 *
 * Gated on `NODE_ENV=production` for the same reason the mockMode guard is:
 * neither condition is meaningful locally, where no real RTDN arrives, and
 * warning unconditionally would fire on nearly every test and drown itself out.
 *
 * Why it matters. The subscription paths re-fetch state from Google before
 * writing, so a forged notification cannot fabricate an entitlement. The voided
 * path does not: it acts on the payload alone, setting a subscription to
 * `canceled` by `purchaseToken` or deleting a one-time purchase row by
 * `orderId`. So the exposure is entitlement *revocation* for a caller who knows
 * or guesses one of those ids — not free entitlement.
 */
/**
 * True when at least one app declares a `pushAudience`, so an incoming RTDN can be
 * cryptographically attributed to Google.
 *
 * Shared by the boot warning and the handler on purpose. When those two answered the
 * question separately they could disagree — the warning saying the endpoint is open
 * while the handler rejects, or worse the reverse.
 */
function googleWebhookIsAuthenticated(config: OneSubServerConfig): boolean {
  return getAppRegistry(config).apps.some((a) => a.google?.pushAudience);
}

/** True when an app opts into running the webhook unauthenticated in production. */
function googleWebhookAllowsUnauthenticated(config: OneSubServerConfig): boolean {
  return getAppRegistry(config).apps.some((a) => a.google?.allowUnauthenticatedWebhook);
}

export function warnIfGoogleWebhookOpen(config: OneSubServerConfig): void {
  if (process.env['NODE_ENV'] !== 'production') return;
  // Nothing to warn about when the route is not mounted at all.
  if (!servesGoogle(config)) return;

  const apps = getAppRegistry(config).apps;

  if (!googleWebhookIsAuthenticated(config)) {
    if (googleWebhookAllowsUnauthenticated(config)) {
      // Explicitly opted in. Still worth a line every boot: whoever reads the logs
      // during an incident should not have to go and check the config to learn that
      // this endpoint trusts its caller.
      log.warn(
        '[onesub] SECURITY: POST /onesub/webhook/google runs unauthenticated by explicit opt-in — ' +
          'google.allowUnauthenticatedWebhook is set and no app sets google.pushAudience. Anything ' +
          'that can reach this endpoint can cancel a subscription or delete a one-time purchase, so ' +
          'the request must already be authenticated in front of this server.',
      );
    } else {
      // Was a silent accept before 0.27.0. It is now a 401, so the warning has to
      // say the endpoint is refusing traffic — an operator reading "insecure" would
      // go looking for a security problem instead of a missing config value.
      log.warn(
        '[onesub] POST /onesub/webhook/google will reject every request with 401 — no configured ' +
          'app sets google.pushAudience, so the Pub/Sub OIDC token cannot be verified. Set ' +
          'google.pushAudience (and google.pushServiceAccountEmail), or set ' +
          'google.allowUnauthenticatedWebhook when something in front of this server already ' +
          'authenticates the request.',
      );
    }
  }

  // Open mode: any packageName is served, so a notification does not even have
  // to name an app this server knows.
  if (!apps.some((a) => a.google?.packageName)) {
    log.warn(
      '[onesub] POST /onesub/webhook/google is in open mode — no configured app declares ' +
        'google.packageName, so notifications for ANY package are accepted. ' +
        'Set google.packageName on each app you serve.',
    );
  }
}

function stateAsOfField(stateAsOf: string | undefined): { stateAsOf?: string } {
  return stateAsOf ? { stateAsOf } : {};
}

/**
 * Re-fetch live state for a notification. A Play outage degrades to "no fresh
 * state" — the notification-derived status is still applied, as before — rather
 * than failing the whole delivery.
 */
async function refetchGoogleSubscription(
  purchaseToken: string,
  subscriptionId: string,
  google: NonNullable<OneSubServerConfig['google']>,
): Promise<SubscriptionInfo | null> {
  try {
    return await validateGoogleReceiptOrThrow(purchaseToken, subscriptionId, google);
  } catch (err) {
    if (!(err instanceof ProviderUnavailableError)) throw err;
    log.warn('[onesub/webhook/google] Play unavailable — applying notification only', {
      purchaseToken,
      err,
    });
    return null;
  }
}

/** Like `refetchGoogleSubscription`, but a transient Play outage throws (so the delivery is retried). */
async function refetchUnlessTransient(
  purchaseToken: string,
  subscriptionId: string,
  google: NonNullable<OneSubServerConfig['google']>,
): Promise<SubscriptionInfo | null> {
  try {
    return await validateGoogleReceiptOrThrow(purchaseToken, subscriptionId, google);
  } catch (err) {
    if (err instanceof ProviderUnavailableError && !err.transient) return null;
    throw err;
  }
}

// Unknown product types must never fall through to a one-time deletion.
function validRefund(event: GoogleVoidedNotification): boolean {
  return (event.productType === 1 || event.productType === 2) &&
    (event.refundType === 1 || event.refundType === 2) &&
    typeof event.purchaseToken === 'string' && !!event.purchaseToken.trim() &&
    (event.productType === 1 || (typeof event.orderId === 'string' && !!event.orderId.trim()));
}

function workPackage(work: GoogleWebhookWork): string {
  const payload = work.kind === 'voided' ? work.voided
    : work.kind === 'oneTimeProduct' ? work.oneTimeProduct : work.notification;
  return payload.packageName;
}

// RTDN carries a Play package, never a client appId or Apple alias.
function googleForPackage(config: OneSubServerConfig, packageName: string): OneSubServerConfig['google'] {
  const registry = getAppRegistry(config);
  if (!registry.apps.some(app => app.google?.packageName)) {
    // Preserve legacy open mode only while Google is still enabled.
    return registry.defaultApp?.google ?? config.google ?? (servesGoogle(config) ? {} : undefined);
  }
  if (!packageName) return;
  const matches = registry.apps.filter(app => app.google?.packageName === packageName);
  return matches.length === 1 ? matches[0]?.google : undefined;
}

/**
 * State-mutating half of the Google webhook: everything AFTER the gate
 * (push-token auth, body validation, idempotency markIfNew, packageName
 * check, RTDN decode) has passed. Called from two places:
 *   - inline by `handleGoogleWebhook` when no queue is configured
 *   - by the webhook queue handler (registered in createWebhookRouter)
 * Throws on store failure — the caller decides the retry semantics (source
 * retry via 5xx inline, queue retry + dead-letter in queue mode).
 */
export async function processGoogleNotification(
  work: GoogleWebhookWork,
  config: OneSubServerConfig & import('@onesub/shared').TenantReversalConfig,
  store: SubscriptionStore,
  purchaseStore: PurchaseStore,
): Promise<void> {
  // Each notification names its own package; use that app's Google credentials
  // rather than whichever app happens to be the default.
  const googleCfg = googleForPackage(config, workPackage(work));
  // A queued refund may outlive its app configuration. Leave it for retry
  // and dead-letter review before touching either store.
  if (!googleCfg) throw new Error('Google webhook package no longer served');

  if (work.kind === 'voided') {
    const { voided } = work;
    if (!validRefund(voided)) throw new Error('Invalid Google refund');
    if (voided.productType === 1) {
      const existing = await store.getByTransactionId(voided.purchaseToken);
      if (existing) {
        // A refund is final, so it applies whatever its time, and records that
        // time: an RTDN from before the refund arriving later must not revive it.
        const asOf = stateAsOfField(laterStateAsOf(existing.stateAsOf, voided.stateAsOf));
        const updated = config.refundPolicy === 'until_expiry'
          ? { ...existing, willRenew: false, ...asOf }
          : { ...existing, status: SUBSCRIPTION_STATUS.CANCELED, ...asOf };
        await store.save(updated);
      } else {
        log.warn('[onesub/webhook/google] voided subscription for unknown purchaseToken', {
          purchaseToken: voided.purchaseToken,
        });
      }
    } else {
      // A quantity-based refund cannot be resolved from this notification alone.
      // Keep the order for reconciliation when using the full-reversal hook.
      if (config.onPurchaseReversal && voided.refundType === 2) {
        log.warn('[onesub/webhook/google] partial refund requires reconciliation', { orderId: voided.orderId });
        return;
      }
      if (voided.refundType === 1) {
        await config.onPurchaseReversal?.({ platform: 'google', transactionId: voided.orderId });
      }
      const removed = await purchaseStore.deletePurchaseByTransactionId(voided.orderId);
      if (!removed) {
        log.warn('[onesub/webhook/google] voided IAP for unknown orderId', { orderId: voided.orderId });
      }
    }
    return;
  }

  // oneTimeProductNotification — consumable / non-consumable purchase signal.
  // The notification carries no userId, so we cannot create a purchase record
  // here (the client's POST /onesub/purchase/validate is the authoritative path).
  // For PURCHASED we acknowledge to prevent the 3-day auto-refund window.
  if (work.kind === 'oneTimeProduct') {
    const { notificationType, purchaseToken, sku } = work.oneTimeProduct;
    if (notificationType === 1 /* PURCHASED */) {
      log.info('[onesub/webhook/google] oneTimeProduct PURCHASED', { productId: sku });
      if (googleCfg?.serviceAccountKey && googleCfg.packageName) {
        void acknowledgeGoogleProduct(purchaseToken, sku, googleCfg).catch(
          (err) =>
            log.warn('[onesub/webhook/google] oneTimeProduct ack failed — 3-day auto-refund risk', {
              productId: sku,
              err,
            }),
        );
      }
    } else {
      // notificationType === 2: CANCELED (user aborted before purchase completed)
      log.info('[onesub/webhook/google] oneTimeProduct CANCELED (pre-completion)', { productId: sku });
    }
    return;
  }

  const { notificationType, purchaseToken, subscriptionId, packageName, stateAsOf: eventAt } = work.notification;

  let finalStatus: SubscriptionInfo['status'] | undefined;
  if (isGoogleActiveNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.ACTIVE;
  } else if (isGoogleGracePeriodNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.GRACE_PERIOD;
  } else if (isGoogleOnHoldNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.ON_HOLD;
  } else if (isGooglePausedNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.PAUSED;
  } else if (isGooglePriceChangeConfirmedNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.ACTIVE;
  } else if (isGoogleCanceledNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.CANCELED;
  } else if (isGoogleExpiredNotification(notificationType)) {
    finalStatus = SUBSCRIPTION_STATUS.EXPIRED;
  }

  const subGoogleCfg = googleCfg;
  // Only simple, timestamped events can skip the read. Keep live re-fetches,
  // final revocations and price-change hooks on the full reconciliation path.
  if (finalStatus && eventAt && !subGoogleCfg?.serviceAccountKey &&
      !isGoogleRevokedNotification(notificationType) &&
      !isGooglePriceChangeConfirmedNotification(notificationType) &&
      await store.tryUpdateGoogleStatus?.(purchaseToken, finalStatus, eventAt)) return;

  const existing = await store.getByTransactionId(purchaseToken);
  // Unknown notifications must preserve the stored state. A revocation is
  // final even when older, while a stale ordinary event requires a live refresh.
  finalStatus ??= existing?.status ?? SUBSCRIPTION_STATUS.ACTIVE;
  const stale = !isGoogleRevokedNotification(notificationType) && isStaleSnapshot(existing, eventAt);

  if (isGooglePriceChangeConfirmedNotification(notificationType) && subGoogleCfg?.onPriceChangeConfirmed) {
    const hook = subGoogleCfg.onPriceChangeConfirmed;
    void Promise.resolve()
      .then(() => hook({ purchaseToken, subscriptionId, packageName }))
      .catch((err) => log.warn('[onesub/webhook/google] onPriceChangeConfirmed hook failed', { err }));
  }

  if (existing) {
    let updated: SubscriptionInfo | null = stale
      ? null
      : { ...existing, status: finalStatus, ...stateAsOfField(laterStateAsOf(existing.stateAsOf, eventAt)) };

    if (subGoogleCfg?.serviceAccountKey) {
      // A stale notification is only applied through a fresh read, so if Play is
      // down for it, fail the delivery and let Pub/Sub retry rather than ack it.
      const fresh = stale
        ? await refetchUnlessTransient(purchaseToken, subscriptionId, subGoogleCfg)
        : await refetchGoogleSubscription(purchaseToken, subscriptionId, subGoogleCfg);
      if (fresh) {
        // Preserve grace/on-hold only when the NOTIFICATION said so — a
        // finalStatus inherited from the stored record (unknown types above)
        // must not block the re-fetched status, or a lost recovery RTDN
        // leaves the record stuck on_hold while Google reports active.
        // A stale one never does: that is the late ON_HOLD that used to leave
        // a recovered subscription stuck on_hold.
        const preserveNotificationStatus =
          !stale &&
          (isGoogleGracePeriodNotification(notificationType) ||
            isGoogleOnHoldNotification(notificationType));
        updated = {
          ...existing,
          status: preserveNotificationStatus ? finalStatus : fresh.status,
          expiresAt: fresh.expiresAt,
          willRenew: fresh.willRenew,
          autoResumeTime: fresh.autoResumeTime,
          linkedPurchaseToken: fresh.linkedPurchaseToken ?? existing.linkedPurchaseToken,
          // A status taken from the notification is only as current as the
          // notification. Stamping the read time on it would make an earlier
          // RECOVERED look older than the ON_HOLD being preserved here.
          ...stateAsOfField(
            preserveNotificationStatus
              ? laterStateAsOf(existing.stateAsOf, eventAt)
              : laterStateAsOf(existing.stateAsOf, eventAt, fresh.stateAsOf),
          ),
        };
      }
    }

    if (!updated) {
      log.info('[onesub/webhook/google] stale notification ignored', {
        purchaseToken,
        notificationType,
      });
      return;
    }
    await store.save(updated);
  } else {
    if (subGoogleCfg?.serviceAccountKey) {
      // No record to fall back on: a Play outage here must fail the delivery so
      // Pub/Sub retries it, or a new subscription is never recorded. Refused
      // credentials are not an outage — retrying for days cannot fix them — so
      // that case is acknowledged and logged, as in 0.27.
      let fresh: SubscriptionInfo | null;
      try {
        fresh = await validateGoogleReceiptOrThrow(purchaseToken, subscriptionId, subGoogleCfg);
      } catch (err) {
        if (!(err instanceof ProviderUnavailableError) || err.transient) throw err;
        log.error('[onesub/webhook/google] Play refused our credentials — unknown token dropped', {
          purchaseToken,
          err,
        });
        fresh = null;
      }
      if (fresh) {
        // Consume the account identity out of the record: it seeds the
        // placeholder userId, but must never be persisted (validate route
        // strips it the same way; stores/status would leak it otherwise).
        const boundAccountId = fresh.boundAccountId;
        delete fresh.boundAccountId;
        if (fresh.linkedPurchaseToken) {
          const previous = await store.getByTransactionId(fresh.linkedPurchaseToken);
          fresh.userId = previous ? previous.userId : boundAccountId ?? purchaseToken;
          if (previous) {
            log.info('[onesub/webhook/google] inherited userId from linkedPurchaseToken', {
              userId: previous.userId,
              linkedPurchaseToken: fresh.linkedPurchaseToken,
              purchaseToken,
            });
          }
        } else {
          fresh.userId = boundAccountId ?? purchaseToken;
        }
        await store.save(fresh);
      }
    } else {
      log.warn('[onesub/webhook/google] Unknown purchase token and no serviceAccountKey to re-fetch', {
        purchaseToken,
      });
    }
  }
}

export async function handleGoogleWebhook(
  req: Request,
  res: Response,
  config: OneSubServerConfig,
  store: SubscriptionStore,
  purchaseStore: PurchaseStore,
  webhookEventStore?: WebhookEventStore,
  webhookQueue?: WebhookQueue,
): Promise<void> {
  // Authenticate before decoding. Check the specific target again below.
  let authenticated: OneSubServerConfig['google'];
  const pushIdentities = getAppRegistry(config)
    .apps.map((app) => app.google)
    .filter((g): g is NonNullable<typeof g> => !!g?.pushAudience);

  if (pushIdentities.length === 0) {
    // No push identity to verify against. Before 0.27.0 this accepted the request,
    // which made a `purchaseToken` or `orderId` sufficient to revoke an entitlement
    // — and for a Google subscription the purchase token IS the record's
    // originalTransactionId, so it is in the database, in RTDN payloads and in logs.
    // Treating it as a secret was never going to work; refusing unattributable
    // requests is what actually removes the capability.
    //
    // Production-gated, matching the mockMode guard and the sandbox-receipt
    // rejection: locally and in CI no real RTDN arrives, and requiring credentials
    // there would break every test and the `onesub dev` server for no security gain.
    if (process.env['NODE_ENV'] === 'production' && !googleWebhookAllowsUnauthenticated(config)) {
      sendError(res, 401, ONESUB_ERROR_CODE.UNAUTHORIZED, 'Unauthorized');
      return;
    }
  } else {
    for (const google of pushIdentities) {
      if (await verifyGooglePushToken(req, google.pushAudience!, google.pushServiceAccountEmail)) {
        authenticated = google;
        break;
      }
    }
    if (!authenticated) {
      sendError(res, 401, ONESUB_ERROR_CODE.UNAUTHORIZED, 'Unauthorized');
      return;
    }
  }

  // `req.body` is undefined for a non-JSON request, and anything for a hostile one.
  const body = (req.body ?? {}) as Partial<GoogleNotificationPayload>;

  if (!body.message?.data) {
    sendError(res, 400, ONESUB_ERROR_CODE.MISSING_MESSAGE_DATA, 'Missing message.data');
    return;
  }

  // Decode + packageName gating stays inline (cheap, and 4xx responses must
  // come from the request cycle — a queued job can't tell the source "don't
  // retry this payload").
  const work = decodeGoogleEvent(body as GoogleNotificationPayload);
  if (!work) {
    res.status(200).json({ received: true });
    return;
  }
  if (work.kind === 'voided' && !validRefund(work.voided)) {
    sendError(res, 400, ONESUB_ERROR_CODE.INVALID_INPUT, 'Invalid Google refund');
    return;
  }

  const target = googleForPackage(config, workPackage(work));
  if (!target) {
    sendError(res, 400, ONESUB_ERROR_CODE.PACKAGE_NAME_MISMATCH, 'Package name mismatch');
    return;
  }
  // Apps without a dedicated audience inherit the shared push gate.
  if (target.pushAudience && target !== authenticated &&
      !await verifyGooglePushToken(req, target.pushAudience, target.pushServiceAccountEmail)) {
    sendError(res, 401, ONESUB_ERROR_CODE.UNAUTHORIZED, 'Unauthorized');
    return;
  }

  // Idempotency gate. Runs BEFORE any enqueue, so in queue mode duplicate
  // Pub/Sub deliveries never produce a second job (complemented by the
  // queue-level jobId dedup below). Capture the marked id once here — it is
  // the only id `unmarkWebhookEvent` may ever release.
  let markedEventId: string | undefined;
  if (webhookEventStore && typeof body.message.messageId === 'string') {
    const fresh = await webhookEventStore.markIfNew('google', body.message.messageId);
    if (!fresh) {
      log.info('[onesub/webhook/google] dedupe: already processed', {
        messageId: body.message.messageId,
      });
      res.status(200).json({ received: true, deduped: true });
      return;
    }
    markedEventId = body.message.messageId;
  }

  if (webhookQueue) {
    // Queue mode: the cheap gating above ran inline; the state-mutating
    // processing runs in the queue handler. Ack as soon as the job is
    // durably accepted.
    //
    // Idempotency tradeoff: once enqueued, transient handler failures are the
    // QUEUE's retries (backoff + dead-letter), not Pub/Sub's — so the event
    // stays marked even if the job ultimately fails. After max attempts the
    // job lands in the dead-letter list; admin replay
    // (POST /onesub/admin/webhook-replay/:id) is the recovery path. Unmarking
    // here would let a Pub/Sub retry race the queue's retries and double-apply.
    try {
      await webhookQueue.enqueue<GoogleWebhookWork>({
        provider: 'google',
        // Stable job id feeds queue-level dedup (BullMQ jobId). Random
        // fallback when the push lacks a messageId — no dedup possible anyway.
        eventId:
          typeof body.message.messageId === 'string' ? body.message.messageId : randomUUID(),
        payload: work,
      });
      res.status(200).json({ received: true, queued: true });
    } catch (err) {
      // Enqueue itself failed (e.g. Redis down) — the job was never durably
      // accepted, so the queue can't retry it. Fall back to source-retry
      // semantics: unmark + 5xx so Pub/Sub redelivers.
      log.error('[onesub/webhook/google] Failed to enqueue webhook job', {
        kind: work.kind,
        messageId: body.message.messageId,
        err,
      });
      await unmarkWebhookEvent(webhookEventStore, 'google', markedEventId);
      sendError(res, 500, ONESUB_ERROR_CODE.WEBHOOK_PROCESSING_FAILED, GOOGLE_FAILURE_MESSAGES[work.kind].message);
    }
    return;
  }

  // Inline mode (no queue configured): process synchronously inside the
  // request. On failure, un-mark the idempotency key so the Pub/Sub retry is
  // processed instead of being deduped — otherwise a transient store failure
  // drops the event forever.
  try {
    await processGoogleNotification(work, config, store, purchaseStore);
    res.status(200).json({ received: true });
  } catch (err) {
    const { logPrefix, message } = GOOGLE_FAILURE_MESSAGES[work.kind];
    log.error(logPrefix, { kind: work.kind, err });
    await unmarkWebhookEvent(webhookEventStore, 'google', markedEventId);
    sendError(res, 500, ONESUB_ERROR_CODE.WEBHOOK_PROCESSING_FAILED, message);
  }
}
