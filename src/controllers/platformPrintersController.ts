import { Request, Response } from 'express';
import { platformPrinterEraseService } from '../services/platformPrinterEraseService';
import { AppError } from '../utils/errors';

interface EraseBody {
  code: string;
  confirmPrinterId: string;
}

/** Platform views of printers. Super admins only; the routes enforce it. */
export class PlatformPrintersController {
  /** Counts of what an erase would remove, and what is still open. Removes nothing. */
  async previewErase(req: Request, res: Response): Promise<void> {
    const preview = await platformPrinterEraseService.preview(req.params.printerId);
    res.json({ status: 'success', data: preview });
  }

  /** Permanently removes the printer. Needs the current authenticator code and its ID. */
  async erasePrinter(req: Request, res: Response): Promise<void> {
    const admin = req.admin;
    if (!admin) throw new AppError('Authentication required', 401);

    const body = req.body as EraseBody;
    const result = await platformPrinterEraseService.erase({
      printerId: req.params.printerId,
      confirmPrinterId: body.confirmPrinterId,
      code: body.code,
      adminId: admin.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ status: 'success', data: result });
  }
}

export const platformPrintersController = new PlatformPrintersController();
