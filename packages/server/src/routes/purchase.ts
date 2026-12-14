import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { PurchaseStatusResponse, OneSubServerConfig } from '@onesub/shared';
import { ROUTES, PURCHASE_TYPE, ONESUB_ERROR_CODE } from '@onesub/shared';
import type { PurchaseStore } from '../store.js';
import { log } from '../logger.js';
import { ProviderUnavailableError } from '../providers/errors.js';
import { sendError, parseOrSend, sendValidationFailure } from '../errors.js';
import { ValidationFailure } from '../services/validation.js';
import { createPurchaseService, purchasesForProduct } from '../services/purchase.js';

const NO_PURCHASE = { valid: false, purchase: null } as const;

const validatePurchaseSchema = z.object({
  platform: z.enum(['apple', 'google']),
  receipt: z.string().min(1).max(10000),
  userId: z.string().min(1).max(256),
  productId: z.string().min(1).max(256),
  type: z.enum([PURCHASE_TYPE.CONSUMABLE, PURCHASE_TYPE.NON_CONSUMABLE]),
  /** Which app this receipt belongs to. Optional — see OneSubServerConfig.apps. */
  appId: z.string().min(1).max(256).optional(),
});

const purchaseStatusQuerySchema = z.object({
  userId: z.string().min(1).max(256),
  productId: z.string().min(1).max(256).optional(),
});

export function createPurchaseRouter(
  config: OneSubServerConfig,
  purchaseStore: PurchaseStore,
  durable = false,
): Router {
  const router = Router();
  const validate = createPurchaseService(config, purchaseStore, durable);

  router.post(ROUTES.VALIDATE_PURCHASE, async (req: Request, res: Response) => {
    const body = parseOrSend(res, validatePurchaseSchema, req.body, { extra: NO_PURCHASE });
    if (!body) return;
    const { userId, productId, platform, type } = body;
    try {
      res.status(200).json(await validate(body));
    } catch (err) {
      if (err instanceof ValidationFailure) {
        sendValidationFailure(res, err, NO_PURCHASE);
        return;
      }
      if (err instanceof ProviderUnavailableError) {
        log.warn('[onesub/purchase/validate] store API unavailable', { userId, productId, platform, err });
        sendError(res, 503, ONESUB_ERROR_CODE.PROVIDER_UNAVAILABLE, 'Store API unavailable — retry later', NO_PURCHASE);
        return;
      }
      log.error('[onesub/purchase/validate] Unexpected error', { userId, productId, platform, type, err });
      sendError(res, 500, ONESUB_ERROR_CODE.INTERNAL_ERROR, 'Internal server error during purchase validation', NO_PURCHASE);
    }
  });

  /**
   * GET /onesub/purchase/status?userId=xxx[&productId=yyy]
   *
   * Returns all purchases for a user, optionally filtered by productId.
   */
  router.get(ROUTES.PURCHASE_STATUS, async (req: Request, res: Response) => {
    const query = parseOrSend(res, purchaseStatusQuerySchema, req.query, {
      extra: { purchases: [] },
    });
    if (!query) return;

    const { userId, productId } = query;

    try {
      // With a productId, push the filter into the store instead of reading
      // every row and discarding most of them. Without one, the route's contract
      // is the user's full history, so a full read is what it asks for.
      const purchases =
        productId !== undefined
          ? await purchasesForProduct(purchaseStore, userId, productId)
          : await purchaseStore.getPurchasesByUserId(userId);

      const response: PurchaseStatusResponse = { purchases };
      res.status(200).json(response);
    } catch (err) {
      log.error('[onesub/purchase/status] Store error', { userId, productId, err });
      sendError(res, 500, ONESUB_ERROR_CODE.STORE_ERROR, 'Internal server error', { purchases: [] });
    }
  });

  return router;
}
