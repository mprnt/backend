import type { PoolClient } from 'pg';
import { Database, db } from '../config/database';
import { AppError } from '../utils/errors';
import type { PrintSettings } from '../types/printJob';
import { PricingService, pricingService } from './pricingService';
import { requestedPaperTypeCode } from './paperTypes';
import { MAX_COPIES_PER_JOB } from '../config/printLimits';
import { PriceTier } from './priceTiers';

/** One printable choice at a kiosk: a paper type in one colour mode, priced. */
export interface KioskOffer {
  paperType: string;
  label: string;
  paperSize: string;
  finish: string;
  colorMode: 'bw' | 'color';
  /** Single-sided price per page at the first band (from 1). Kept for older clients. */
  pricePerPage: number;
  /** Price per physical sheet at the first band, when a printer here can print double-sided. */
  doublePricePerSheet: number | null;
  /** Single-sided bands, cheapest first. A job is priced at the band it reaches. */
  tiers: PriceTier[];
  /** Double-sided bands per physical sheet, or null when no printer here can print two sides. */
  doubleTiers: PriceTier[] | null;
  doubleSided: boolean;
  maxCopies: number;
}

interface CapableRow {
  supports_color: boolean;
  supports_double_sided: boolean;
  max_copies: number;
  paper_type_code: string;
}

interface CatalogueRow {
  code: string;
  label: string;
  paper_size: string;
  finish: string;
}

/** A printer at the kiosk that can take work right now. */
const CAPABLE_PRINTERS_SQL = `
  SELECT p.supports_color, p.supports_double_sided, p.max_copies,
         l.paper_type_code
    FROM printers p
    JOIN printer_paper_loadouts l
      ON l.printer_id = p.id AND l.enabled
   WHERE p.kiosk_id = $1
     AND p.revoked_at IS NULL
     AND p.status <> 'maintenance'`;

/**
 * What a kiosk can print, and what it costs. An offer exists only when some
 * printer at the kiosk has the paper loaded, can do the colour mode, and has a
 * price for it. Nothing else is offered and nothing else is accepted.
 */
export class KioskOfferService {
  constructor(
    private database: Database = db,
    private pricing: Pick<PricingService, 'resolveTiers'> = pricingService
  ) {}

  async getOffers(kioskUuid: string): Promise<KioskOffer[]> {
    const [printers, catalogue] = await Promise.all([
      this.database.query<CapableRow>(CAPABLE_PRINTERS_SQL, [kioskUuid]),
      this.database.query<CatalogueRow>(
        `SELECT code, label, paper_size, finish FROM paper_types WHERE active ORDER BY sort_order`
      ),
    ]);

    const offers: KioskOffer[] = [];

    for (const type of catalogue.rows) {
      for (const colorMode of ['bw', 'color'] as const) {
        const able = printers.rows.filter(
          (p) => p.paper_type_code === type.code && (colorMode === 'bw' || p.supports_color)
        );
        if (able.length === 0) continue;

        const tiers = await this.pricing.resolveTiers(type.code, colorMode, kioskUuid);
        if (tiers === null) continue;

        const doubleSided = able.some((p) => p.supports_double_sided);
        const doubleTiers = doubleSided
          ? await this.pricing.resolveTiers(type.code, colorMode, kioskUuid, 'double')
          : null;

        offers.push({
          paperType: type.code,
          label: type.label,
          paperSize: type.paper_size,
          finish: type.finish,
          colorMode,
          pricePerPage: tiers[0].pricePerUnit,
          doublePricePerSheet: doubleTiers ? doubleTiers[0].pricePerUnit : null,
          tiers,
          doubleTiers,
          doubleSided,
          maxCopies: Math.min(MAX_COPIES_PER_JOB, Math.max(...able.map((p) => p.max_copies))),
        });
      }
    }

    return offers;
  }

  /**
   * Throws unless some printer at the kiosk can produce these settings exactly:
   * paper type loaded, colour mode supported, duplex if asked, copies within
   * the printer's limit. Runs inside the caller's transaction so the check and
   * the write see the same data.
   */
  async assertProducible(
    client: Pick<PoolClient, 'query'>,
    kioskUuid: string,
    settings: Pick<PrintSettings, 'paperType' | 'paperSize' | 'colorMode' | 'printSides' | 'copies'>
  ): Promise<void> {
    const code = requestedPaperTypeCode(settings);
    const result = await client.query<CapableRow>(
      `${CAPABLE_PRINTERS_SQL} AND l.paper_type_code = $2`,
      [kioskUuid, code]
    );

    const can = result.rows.some(
      (p) =>
        (settings.colorMode !== 'color' || p.supports_color) &&
        (settings.printSides !== 'double' || p.supports_double_sided) &&
        settings.copies <= p.max_copies
    );

    if (!can) {
      throw new AppError(
        'No printer at this kiosk can produce that combination. Choose another paper or colour option.',
        422,
        'CONFIGURATION_NOT_AVAILABLE'
      );
    }
  }
}

export const kioskOfferService = new KioskOfferService();
