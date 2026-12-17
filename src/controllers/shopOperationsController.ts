import { Request, Response } from 'express';
import { AppError } from '../utils/errors';
import { printerLoadoutService } from '../services/printerLoadoutService';
import { pricingRuleService } from '../services/pricingRuleService';

interface SetLoadoutsBody {
  paperTypeCodes: string[];
}

interface SetPriceGridBody {
  kioskId?: string | null;
  rates: Array<{
    paperType: string;
    colorMode: 'bw' | 'color';
    printSides?: 'single' | 'double';
    minUnits?: number;
    pricePerPage: number;
  }>;
}

/**
 * The shop's own printers and prices. Every handler takes the shop from the
 * caller's session, never from the request, and refuses platform accounts that
 * are not attached to a shop.
 */
export class ShopOperationsController {
  private ownShopId(req: Request): string {
    const organizationId = req.admin!.organizationId;
    if (!organizationId || req.admin!.role === 'super_admin') {
      throw new AppError('This account is not attached to a shop', 404);
    }
    return organizationId;
  }

  private actor(req: Request) {
    return {
      id: req.admin!.id,
      scope: 'shop' as const,
    };
  }

  async listPrinters(req: Request, res: Response): Promise<void> {
    const printers = await printerLoadoutService.listPrinters(this.ownShopId(req));
    res.json({ status: 'success', data: printers });
  }

  async getLoadouts(req: Request, res: Response): Promise<void> {
    const loadouts = await printerLoadoutService.getForPrinter(
      req.params.printerId,
      this.ownShopId(req)
    );
    res.json({ status: 'success', data: loadouts });
  }

  async setLoadouts(req: Request, res: Response): Promise<void> {
    const body = req.body as SetLoadoutsBody;
    const loadouts = await printerLoadoutService.setEnabled({
      printerUuid: req.params.printerId,
      paperTypeCodes: body.paperTypeCodes,
      organizationId: this.ownShopId(req),
      actor: this.actor(req),
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    res.json({ status: 'success', data: loadouts });
  }

  async getPriceGrid(req: Request, res: Response): Promise<void> {
    const kioskId = typeof req.query.kioskId === 'string' ? req.query.kioskId : null;
    const grid = await pricingRuleService.getGrid(this.ownShopId(req), kioskId);
    res.json({ status: 'success', data: grid });
  }

  async setPriceGrid(req: Request, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const body = req.body as SetPriceGridBody;
    const kioskId = body.kioskId ?? null;

    await pricingRuleService.setRates({
      organizationId,
      kioskId,
      rates: body.rates.map((r) => ({
        paperType: r.paperType,
        colorMode: r.colorMode,
        printSides: r.printSides ?? 'single',
        minUnits: r.minUnits ?? 1,
        pricePerPage: r.pricePerPage,
      })),
      actor: this.actor(req),
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });

    const grid = await pricingRuleService.getGrid(organizationId, kioskId);
    res.status(201).json({ status: 'success', data: grid });
  }
}

export const shopOperationsController = new ShopOperationsController();
