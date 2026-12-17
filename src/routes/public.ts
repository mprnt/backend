import { subscriptionService } from '../services/subscriptionService';
import { Request, Response, Router } from 'express';
import { leadController } from '../controllers/leadController';
import { validate } from '../middleware/validate';
import { leadRateLimiter } from '../middleware/rateLimiter';
import { createLeadSchema } from '../validators/leadValidator';
import { asyncHandler } from '../utils/asyncHandler';
import { pricingService } from '../services/pricingService';
import { sessionService } from '../services/sessionService';
import { kioskOfferService } from '../services/kioskOfferService';
import { cashPaymentService } from '../services/cashPaymentService';

const router = Router();

/**
 * @swagger
 * /public/leads:
 *   post:
 *     summary: Submit a contact-form lead (MPrint Web)
 *     tags: [Public]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, message]
 *             properties:
 *               name: { type: string, maxLength: 100 }
 *               email: { type: string, format: email }
 *               message: { type: string, maxLength: 2000 }
 *               phone: { type: string, maxLength: 20 }
 *               company: { type: string, maxLength: 150 }
 *               source: { type: string, maxLength: 50, default: web }
 *               website: { type: string, description: Honeypot; leave empty }
 *     responses:
 *       201: { description: Lead stored }
 *       400: { description: Validation error }
 *       429: { description: Too many submissions }
 */
router.post(
  '/leads',
  leadRateLimiter,
  validate(createLeadSchema, 'body'),
  asyncHandler(leadController.createLead.bind(leadController))
);

/**
 * Current per-page rates for a kiosk (by its code, e.g. KIOSK001), as set from
 * the admin dashboard. The QR app shows its estimate from these, so the number
 * a customer sees before the job is created matches what they are charged.
 * An unknown or missing kiosk gets the platform default.
 */
router.get(
  '/pricing',
  asyncHandler(async (req: Request, res: Response) => {
    const code = typeof req.query.kioskId === 'string' ? req.query.kioskId : undefined;
    const kiosk = code ? await sessionService.getKioskByKioskId(code) : null;
    // The flat rates are the A4 plain rules: the paper they have always applied to.
    // They come from the same rules the shop sets; the legacy list is only a fallback.
    const [prices, bw, colour] = await Promise.all([
      pricingService.resolvePrices(kiosk?.id),
      pricingService.resolveTiers('A4_PLAIN', 'bw', kiosk?.id),
      pricingService.resolveTiers('A4_PLAIN', 'color', kiosk?.id),
    ]);

    res.json({
      status: 'success',
      data: {
        bwPerPage: bw ? bw[0].pricePerUnit : prices.bwPerPage,
        colorPerPage: colour ? colour[0].pricePerUnit : prices.colorPerPage,
        minCharge: prices.minCharge,
        currency: 'INR',
      },
    });
  })
);

/**
 * What a QR point can print right now, with prices. Only combinations a printer
 * at this kiosk has loaded, can colour, and has a price for are listed. The QR
 * app builds its paper and colour choices from this list alone.
 */
router.get(
  '/options',
  asyncHandler(async (req: Request, res: Response) => {
    const code = typeof req.query.kioskId === 'string' ? req.query.kioskId : undefined;
    const kiosk = code ? await sessionService.getKioskByKioskId(code) : null;

    const locked = kiosk ? await subscriptionService.isKioskLocked(kiosk.id) : false;

    if (!kiosk || kiosk.status !== 'active' || locked) {
      res.json({
        status: 'success',
        data: { kioskId: code ?? null, currency: 'INR', minCharge: 0, options: [] },
      });
      return;
    }

    const [options, prices, cash] = await Promise.all([
      kioskOfferService.getOffers(kiosk.id),
      pricingService.resolvePrices(kiosk.id),
      cashPaymentService.cashSettingsForKiosk(kiosk.id),
    ]);

    res.json({
      status: 'success',
      data: {
        kioskId: kiosk.kiosk_id,
        currency: 'INR',
        minCharge: prices.minCharge,
        options,
        cash,
      },
    });
  })
);

export default router;
