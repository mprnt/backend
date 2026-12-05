import { Request, Response } from 'express';
import { AppError } from '../utils/errors';
import { subscriptionService } from '../services/subscriptionService';

/** The shop's monthly software subscription. The shop comes from the caller's session only. */
export class SubscriptionController {
  private ownShopId(req: Request): string {
    const organizationId = req.admin!.organizationId;
    if (!organizationId || req.admin!.role === 'super_admin') {
      throw new AppError('This account is not attached to a shop', 404);
    }
    return organizationId;
  }

  async get(req: Request, res: Response): Promise<void> {
    const data = await subscriptionService.dashboard(this.ownShopId(req));
    res.json({ status: 'success', data });
  }

  async pay(req: Request, res: Response): Promise<void> {
    const data = await subscriptionService.startPayment(this.ownShopId(req));
    res.json({ status: 'success', data });
  }
}

export const subscriptionController = new SubscriptionController();
