import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { OneSubServerConfig } from '@onesub/shared';
import { ROUTES, ONESUB_ERROR_CODE } from '@onesub/shared';
import type { SubscriptionStore } from '../store.js';
import { log } from '../logger.js';
import { ProviderUnavailableError } from '../providers/errors.js';
import { sendError, parseOrSend, sendValidationFailure } from '../errors.js';
import { ValidationFailure } from '../services/validation.js';
import { createSubscriptionService } from '../services/subscription.js';

const NO_SUB = { valid: false, subscription: null } as const;

const validateSchema = z.object({
  platform: z.enum(['apple', 'google']),
  receipt: z.string().min(1).max(10000),
  userId: z.string().min(1).max(256),
  productId: z.string().min(1).max(256),
  /** Which app this receipt belongs to. Optional — see OneSubServerConfig.apps. */
  appId: z.string().min(1).max(256).optional(),
});

export function createValidateRouter(
  config: OneSubServerConfig,
  store: SubscriptionStore,
  durable = false,
): Router {
  const router = Router();
  const validate = createSubscriptionService(config, store, durable);

  router.post(ROUTES.VALIDATE, async (req: Request, res: Response) => {
    const body = parseOrSend(res, validateSchema, req.body, { extra: NO_SUB });
    if (!body) return;
    const { userId, productId, platform } = body;
    try {
      res.status(200).json(await validate(body));
    } catch (err) {
      if (err instanceof ValidationFailure) {
        sendValidationFailure(res, err, NO_SUB);
        return;
      }
      if (err instanceof ProviderUnavailableError) {
        log.warn('[onesub/validate] store API unavailable', { userId, productId, platform, err });
        sendError(res, 503, ONESUB_ERROR_CODE.PROVIDER_UNAVAILABLE, 'Store API unavailable — retry later', NO_SUB);
        return;
      }
      log.error('[onesub/validate] Unexpected error', { userId, productId, platform, err });
      sendError(res, 500, ONESUB_ERROR_CODE.INTERNAL_ERROR, 'Internal server error during receipt validation', NO_SUB);
    }
  });

  return router;
}
