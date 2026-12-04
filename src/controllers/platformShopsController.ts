import { Request, Response } from 'express';
import { platformShopService } from '../services/platformShopService';

/** Platform, read-only views of shops. Super admins only; the route enforces it. */
export class PlatformShopsController {
  async listShops(_req: Request, res: Response): Promise<void> {
    const shops = await platformShopService.listShops();
    res.json({ status: 'success', data: shops });
  }

  async shopOverview(req: Request, res: Response): Promise<void> {
    const overview = await platformShopService.shopOverview(req.params.organizationId);
    res.json({ status: 'success', data: overview });
  }
}

export const platformShopsController = new PlatformShopsController();
