import { Request, Response } from 'express';
import { AppError } from '../utils/errors';
import { cashPaymentService } from '../services/cashPaymentService';
import { cashApprovalEvents } from '../services/cashApprovalEvents';
import { organizationService } from '../services/organizationService';
import logger from '../utils/logger';

/**
 * Shop staff side of cash payments: see the waiting orders, approve or reject them, and get
 * live updates. Every request is scoped to the caller's own shop, read from the session.
 */
export class CashApprovalController {
  private ownShopId(req: Request): string {
    const organizationId = req.admin!.organizationId;
    if (!organizationId || req.admin!.role === 'super_admin') {
      throw new AppError('This account is not attached to a shop', 404);
    }
    return organizationId;
  }

  /** GET /shop/cash-approvals — waiting orders, plus the last day's decisions. */
  async list(req: Request, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const data = await cashPaymentService.listForShop(organizationId);
    res.json({ status: 'success', data });
  }

  /** POST /shop/cash-approvals/:orderId/approve — the staff member has the cash. */
  async approve(req: Request, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const staffId = req.admin!.id;
    const result = await cashPaymentService.approve({
      orderId: req.params.orderId,
      organizationId,
      staffId,
    });

    logger.info('Cash approved by shop staff', {
      orderId: req.params.orderId,
      staffId,
      organizationId,
    });
    res.json({
      status: 'success',
      message: 'Payment approved. The job is going to the printer.',
      data: result,
    });
  }

  /** POST /shop/cash-approvals/:orderId/reject */
  async reject(req: Request, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const body = req.body as { reason?: unknown };
    const reason =
      typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;
    const result = await cashPaymentService.reject({
      orderId: req.params.orderId,
      organizationId,
      staffId: req.admin!.id,
      reason,
    });
    res.json({
      status: 'success',
      message: 'Order rejected. The customer can pay online instead.',
      data: result,
    });
  }

  /**
   * GET /shop/cash-approvals/stream — server-sent events for this shop only. The dashboard
   * reads it with fetch (it needs the bearer header); it falls back to polling if it drops.
   */
  stream(req: Request, res: Response): void {
    const organizationId = this.ownShopId(req);

    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    res.write('event: ready\ndata: {}\n\n');

    const unsubscribe = cashApprovalEvents.subscribe(organizationId, (event) => {
      res.write(`event: cash\ndata: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  /** PUT /shop/cash-settings — the shop turns cash on or off, and sets its limit. Owners only. */
  async updateSettings(req: Request, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const { enabled, maxAmount } = req.body as { enabled: boolean; maxAmount: number };
    await organizationService.setCashSettings(organizationId, { enabled, maxAmount });
    res.json({ status: 'success', data: { enabled, maxAmount } });
  }
}

export const cashApprovalController = new CashApprovalController();

/** The customer's side: choose cash, and leave the waiting screen. */
export class CashCustomerController {
  /** POST /print-jobs/:jobId/payment/cash — the customer chose to pay cash at the counter. */
  async createOrder(req: Request, res: Response): Promise<void> {
    const order = await cashPaymentService.createOrder(req.params.jobId);
    res.status(201).json({ status: 'success', data: order });
  }

  /** POST /payment/order/:orderId/cancel — the customer leaves the waiting screen. */
  async cancelOrder(req: Request, res: Response): Promise<void> {
    const result = await cashPaymentService.cancel(req.params.orderId);
    res.json({ status: 'success', data: result });
  }
}

export const cashCustomerController = new CashCustomerController();
