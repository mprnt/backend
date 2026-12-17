import { Database, db } from '../config/database';
import { latestTierSets } from './priceTiers';
import { AppError } from '../utils/errors';
import { PrinterLoadoutService, ShopPrinter } from './printerLoadoutService';
import { SubscriptionService, subscriptionService, SubscriptionView } from './subscriptionService';

export interface PlatformShopSummary {
  id: string;
  name: string;
  slug: string;
  status: string;
  kiosks: number;
  printers: number;
  enabledLoadouts: number;
  lastActivityAt: Date | null;
}

export interface PlatformShopLoadout {
  paperTypeCode: string;
  enabled: boolean;
  updatedAt: Date;
}

export interface PlatformShopPrinter extends ShopPrinter {
  loadouts: PlatformShopLoadout[];
}

/** One rate in force: for a partner (organizationId set) or the MPRNT default (null). */
export interface PlatformRate extends PlatformShopPrice {
  organizationId: string | null;
}

export interface PlatformShopPrice {
  kioskId: string | null;
  paperTypeCode: string;
  paperTypeLabel: string;
  colorMode: 'bw' | 'color';
  /** single: price per page. double: price per physical sheet. */
  printSides: 'single' | 'double';
  /** The band this price starts at. The first band is 1. */
  minUnits: number;
  pricePerPage: number;
  effectiveFrom: Date;
}

export interface PlatformShopOverview {
  shop: { id: string; name: string; slug: string; status: string };
  subscription: SubscriptionView;
  printers: PlatformShopPrinter[];
  /** Prices in force now. A kiosk-level price beats the shop-level one for that kiosk. */
  currentPrices: PlatformShopPrice[];
  /** Prices that take effect later. Shown so a super admin can see what is coming. */
  scheduledPrices: PlatformShopPrice[];
}

interface SummaryRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  kiosks: number;
  printers: number;
  enabled_loadouts: number;
  last_activity_at: Date | null;
}

interface RateRow extends PriceRow {
  organization_id: string | null;
}

interface PriceRow {
  min_units: number;
  kiosk_id: string | null;
  paper_type_code: string;
  paper_type_label: string;
  color_mode: 'bw' | 'color';
  print_sides: 'single' | 'double';
  price_per_page: string;
  effective_from: Date;
}

interface LoadoutRow {
  printer_id: string;
  paper_type_code: string;
  enabled: boolean;
  updated_at: Date;
}

/**
 * Read-only platform view of every shop: what it has, what is enabled, and what
 * it charges. Super admins only (enforced by the route). Nothing here writes.
 */
export class PlatformShopService {
  private loadouts: PrinterLoadoutService;

  constructor(
    private database: Database = db,
    private subscriptions: Pick<SubscriptionService, 'read'> = subscriptionService
  ) {
    this.loadouts = new PrinterLoadoutService(database);
  }

  /**
   * The rates in force for every partner, and the MPRNT default (organizationId null).
   * Same source as the shop's own price grid: shop_price_rules, latest row per scope,
   * paper type, colour and sides. Scheduled rows are left out.
   */
  async currentRates(): Promise<PlatformRate[]> {
    const result = await this.database.query<RateRow>(
      `SELECT r.organization_id, r.kiosk_id, r.paper_type_code, pt.label AS paper_type_label,
              r.color_mode, r.print_sides, r.min_units, r.price_per_page, r.effective_from
         FROM shop_price_rules r
         JOIN paper_types pt ON pt.code = r.paper_type_code
        WHERE r.effective_from <= NOW()
        ORDER BY r.organization_id NULLS FIRST, r.kiosk_id NULLS FIRST, r.paper_type_code,
                 r.color_mode, r.print_sides, r.min_units`
    );
    return latestTierSets(
      result.rows.map((r) => ({
        ...r,
        groupKey: `${r.organization_id ?? 'platform'}|${r.kiosk_id ?? 'shop'}|${r.paper_type_code}|${r.color_mode}|${r.print_sides}`,
        effectiveFrom: r.effective_from,
      }))
    ).map((r) => ({
      organizationId: r.organization_id,
      kioskId: r.kiosk_id,
      paperTypeCode: r.paper_type_code,
      paperTypeLabel: r.paper_type_label,
      colorMode: r.color_mode,
      printSides: r.print_sides,
      minUnits: Number(r.min_units),
      pricePerPage: parseFloat(r.price_per_page),
      effectiveFrom: r.effective_from,
    }));
  }

  async listShops(): Promise<PlatformShopSummary[]> {
    const result = await this.database.query<SummaryRow>(
      `SELECT o.id, o.name, o.slug, o.status,
              (SELECT count(*) FROM kiosks k WHERE k.organization_id = o.id)::int AS kiosks,
              (SELECT count(*) FROM printers p JOIN kiosks k ON k.id = p.kiosk_id
                WHERE k.organization_id = o.id AND p.revoked_at IS NULL)::int AS printers,
              (SELECT count(*) FROM printers p JOIN kiosks k ON k.id = p.kiosk_id
                JOIN printer_paper_loadouts l ON l.printer_id = p.id
                WHERE k.organization_id = o.id AND p.revoked_at IS NULL AND l.enabled)::int AS enabled_loadouts,
              (SELECT max(a.created_at) FROM audit_logs a WHERE a.organization_id = o.id) AS last_activity_at
         FROM organizations o
        WHERE o.deleted_at IS NULL
        ORDER BY o.name`
    );
    return result.rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      status: r.status,
      kiosks: r.kiosks,
      printers: r.printers,
      enabledLoadouts: r.enabled_loadouts,
      lastActivityAt: r.last_activity_at,
    }));
  }

  async shopOverview(organizationId: string): Promise<PlatformShopOverview> {
    const org = await this.database.query<{
      id: string;
      name: string;
      slug: string;
      status: string;
    }>(`SELECT id, name, slug, status FROM organizations WHERE id = $1 AND deleted_at IS NULL`, [
      organizationId,
    ]);
    if (!org.rows[0]) {
      throw new AppError('Shop not found', 404);
    }

    const printers = await this.loadouts.listPrinters(organizationId);
    const printerIds = printers.map((p) => p.id);
    const loadouts = printerIds.length
      ? await this.database.query<LoadoutRow>(
          `SELECT printer_id, paper_type_code, enabled, updated_at
             FROM printer_paper_loadouts
            WHERE printer_id = ANY($1::uuid[])
            ORDER BY paper_type_code`,
          [printerIds]
        )
      : { rows: [] as LoadoutRow[] };

    const byPrinter = new Map<string, PlatformShopLoadout[]>();
    for (const l of loadouts.rows) {
      const list = byPrinter.get(l.printer_id) ?? [];
      list.push({ paperTypeCode: l.paper_type_code, enabled: l.enabled, updatedAt: l.updated_at });
      byPrinter.set(l.printer_id, list);
    }

    // Every band in force: a price set is several rows, so no DISTINCT ON here.
    const currentRows = await this.database.query<PriceRow>(
      `SELECT r.kiosk_id, r.paper_type_code, pt.label AS paper_type_label, r.color_mode,
              r.print_sides, r.min_units, r.price_per_page, r.effective_from
         FROM shop_price_rules r
         JOIN paper_types pt ON pt.code = r.paper_type_code
        WHERE r.organization_id = $1 AND r.effective_from <= NOW()
        ORDER BY r.kiosk_id NULLS FIRST, r.paper_type_code, r.color_mode, r.print_sides, r.min_units`,
      [organizationId]
    );
    const current = {
      rows: latestTierSets(
        currentRows.rows.map((r) => ({
          ...r,
          groupKey: `${r.kiosk_id ?? 'shop'}|${r.paper_type_code}|${r.color_mode}|${r.print_sides}`,
          effectiveFrom: r.effective_from,
        }))
      ),
    };

    const scheduled = await this.database.query<PriceRow>(
      `SELECT r.kiosk_id, r.paper_type_code, pt.label AS paper_type_label, r.color_mode,
              r.print_sides, r.min_units, r.price_per_page, r.effective_from
         FROM shop_price_rules r
         JOIN paper_types pt ON pt.code = r.paper_type_code
        WHERE r.organization_id = $1 AND r.effective_from > NOW()
        ORDER BY r.effective_from, r.kiosk_id NULLS FIRST, r.paper_type_code, r.color_mode, r.print_sides, r.min_units`,
      [organizationId]
    );

    const toPrice = (r: PriceRow): PlatformShopPrice => ({
      kioskId: r.kiosk_id,
      paperTypeCode: r.paper_type_code,
      paperTypeLabel: r.paper_type_label,
      colorMode: r.color_mode,
      printSides: r.print_sides,
      minUnits: Number(r.min_units),
      pricePerPage: parseFloat(r.price_per_page),
      effectiveFrom: r.effective_from,
    });

    const subscription = await this.subscriptions.read(organizationId);
    if (!subscription) {
      throw new AppError('Shop not found', 404);
    }

    return {
      shop: org.rows[0],
      subscription,
      printers: printers.map((p) => ({ ...p, loadouts: byPrinter.get(p.id) ?? [] })),
      currentPrices: current.rows.map(toPrice),
      scheduledPrices: scheduled.rows.map(toPrice),
    };
  }
}

export const platformShopService = new PlatformShopService();
