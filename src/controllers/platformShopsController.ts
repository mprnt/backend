import { Request, Response } from 'express';
import { platformShopService } from '../services/platformShopService';
import { platformShopEraseService } from '../services/platformShopEraseService';
import { AppError } from '../utils/errors';

interface EraseBody {
  code: string;
  confirmSlug: string;
}

/**
 * Platform views of shops. Super admins only; the routes enforce it.
 * Erasing a shop is the one write here, and it is permanent.
 */
export class PlatformShopsController {
  async listShops(_req: Request, res: Response): Promise<void> {
    const shops = await platformShopService.listShops();
    res.json({ status: 'success', data: shops });
  }

  /** Every rate in force, for every partner and the MPRNT default. Read only. */
  async currentRates(_req: Request, res: Response): Promise<void> {
    const rates = await platformShopService.currentRates();
    res.json({ status: 'success', data: rates });
  }

  async shopOverview(req: Request, res: Response): Promise<void> {
    const overview = await platformShopService.shopOverview(req.params.organizationId);
    res.json({ status: 'success', data: overview });
  }

  /** Counts of what an erase would remove. Removes nothing. */
  async previewErase(req: Request, res: Response): Promise<void> {
    const preview = await platformShopEraseService.preview(req.params.organizationId);
    res.json({ status: 'success', data: preview });
  }

  /** Permanently removes the shop. Needs the current authenticator code and the slug. */
  async eraseShop(req: Request, res: Response): Promise<void> {
    const admin = req.admin;
    if (!admin) throw new AppError('Authentication required', 401);

    const body = req.body as EraseBody;
    const result = await platformShopEraseService.erase({
      organizationId: req.params.organizationId,
      confirmSlug: body.confirmSlug,
      code: body.code,
      adminId: admin.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ status: 'success', data: result });
  }
}

export const platformShopsController = new PlatformShopsController();
