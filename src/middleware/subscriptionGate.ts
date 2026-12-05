import { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/errors';
import { subscriptionService } from '../services/subscriptionService';

/** Paths a locked shop can still reach: sign-in, and the billing screens that pay the bill. */
const OPEN_PREFIXES = ['/auth/', '/billing/'];

/**
 * A shop past its grace period can only reach sign-in and billing. Everything
 * else answers 402 SUBSCRIPTION_LOCKED. Platform accounts are never locked.
 */
export const requireActiveSubscription = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const admin = req.admin;
    if (!admin || admin.isSuperAdmin || !admin.organizationId) {
      next();
      return;
    }
    if (OPEN_PREFIXES.some((p) => req.path.startsWith(p))) {
      next();
      return;
    }
    if (await subscriptionService.isLocked(admin.organizationId)) {
      next(
        new AppError('Subscription payment is due. Pay to continue.', 402, 'SUBSCRIPTION_LOCKED')
      );
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
};
