import { Database, db } from '../config/database';
import { AppError } from '../utils/errors';
import type { PoolClient } from 'pg';
import { auditService, ActorScope } from './auditService';

/** Sanity ceiling per page. Anything above is almost certainly a typing error. */
const MAX_PRICE_PER_PAGE = 1000;

export interface PriceRate {
  paperType: string;
  colorMode: 'bw' | 'color';
  /** Defaults to single-sided. A double-sided rate is per physical sheet. */
  printSides?: 'single' | 'double';
  pricePerPage: number;
}

export interface SetPriceRulesParams {
  organizationId: string;
  /** Null sets the shop-wide price; a kiosk id sets an override for that point. */
  kioskId?: string | null;
  rates: PriceRate[];
  actor: { id: string | null; scope: ActorScope };
  ipAddress?: string;
  userAgent?: string;
}

export interface PriceGridRow {
  paperType: string;
  label: string;
  paperSize: string;
  finish: string;
  colorMode: 'bw' | 'color';
  /** Shop-wide single-sided rule in force, or null. */
  shopPrice: number | null;
  /** Kiosk single-sided override in force, or null. Only set when a kiosk was asked for. */
  kioskPrice: number | null;
  /** Shop-wide double-sided price per sheet, or null (the single-sided price then applies). */
  shopDoublePrice: number | null;
  /** Kiosk double-sided price per sheet override, or null. */
  kioskDoublePrice: number | null;
}

interface GridRow {
  paper_type_code: string;
  label: string;
  paper_size: string;
  finish: string;
  color_mode: 'bw' | 'color';
  shop_price: string | number | null;
  kiosk_price: string | number | null;
  shop_double_price: string | number | null;
  kiosk_double_price: string | number | null;
}

/**
 * Shop price rules per paper type and colour. Rows are append-only: a change
 * inserts rows effective now, so a quote already shown cannot move, and the
 * audit trail keeps the old prices.
 */
export class PricingRuleService {
  constructor(private database: Database = db) {}

  /**
   * Write a set of rates in one transaction, with one audit row describing the
   * whole change. Every paper type must be active, and a kiosk must belong to
   * the shop. Any refusal writes nothing.
   */
  async setRates(params: SetPriceRulesParams): Promise<void> {
    if (params.rates.length === 0) {
      throw new AppError('No rates to save', 400, 'NO_RATES');
    }
    for (const rate of params.rates) {
      if (!Number.isFinite(rate.pricePerPage) || rate.pricePerPage < 0) {
        throw new AppError('Price per page must be zero or more', 400, 'INVALID_PRICE');
      }
      if (rate.pricePerPage > MAX_PRICE_PER_PAGE) {
        throw new AppError(
          `Price per page cannot exceed ${MAX_PRICE_PER_PAGE}`,
          400,
          'INVALID_PRICE'
        );
      }
    }

    const client = await this.database.getClient();

    try {
      await client.query('BEGIN');

      const codes = [...new Set(params.rates.map((r) => r.paperType))];
      const active = await client.query<{ code: string }>(
        `SELECT code FROM paper_types WHERE active AND code = ANY($1::text[])`,
        [codes]
      );
      const activeSet = new Set(active.rows.map((r) => r.code));
      const inactive = codes.filter((c) => !activeSet.has(c));
      if (inactive.length > 0) {
        throw new AppError(
          `Paper type not available: ${inactive.join(', ')}`,
          400,
          'PAPER_TYPE_NOT_AVAILABLE'
        );
      }

      if (params.kioskId) {
        const kiosk = await client.query(
          `SELECT 1 FROM kiosks WHERE id = $1 AND organization_id = $2`,
          [params.kioskId, params.organizationId]
        );
        if (kiosk.rows.length === 0) {
          throw new AppError('Kiosk not found', 404);
        }
      }

      const before = await this.currentRates(client, params.organizationId, params.kioskId ?? null);

      for (const rate of params.rates) {
        await client.query(
          `INSERT INTO shop_price_rules
             (organization_id, kiosk_id, paper_type_code, color_mode, print_sides, price_per_page, effective_from, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)`,
          [
            params.organizationId,
            params.kioskId ?? null,
            rate.paperType,
            rate.colorMode,
            rate.printSides ?? 'single',
            rate.pricePerPage,
            params.actor.id,
          ]
        );
      }

      await auditService.record(
        {
          actorId: params.actor.id,
          actorScope: params.actor.scope,
          organizationId: params.organizationId,
          action: 'pricing.rules.updated',
          resourceType: params.kioskId ? 'kiosk' : 'organization',
          resourceId: params.kioskId ?? params.organizationId,
          details: {
            before,
            after: params.rates.map((r) => ({
              paperType: r.paperType,
              colorMode: r.colorMode,
              printSides: r.printSides ?? 'single',
              pricePerPage: r.pricePerPage,
            })),
          },
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        client
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The grid a shop edits: every active paper type in each colour mode, with the
   * shop-wide rule and, when a kiosk is named, that kiosk's override.
   */
  async getGrid(organizationId: string, kioskId: string | null): Promise<PriceGridRow[]> {
    if (kioskId) {
      const owned = await this.database.query(
        `SELECT 1 FROM kiosks WHERE id = $1 AND organization_id = $2`,
        [kioskId, organizationId]
      );
      if (owned.rows.length === 0) {
        throw new AppError('Kiosk not found', 404);
      }
    }

    const result = await this.database.query<GridRow>(
      `SELECT pt.code AS paper_type_code, pt.label, pt.paper_size, pt.finish,
              m.color_mode,
              (SELECT spr.price_per_page FROM shop_price_rules spr
                WHERE spr.organization_id = $1 AND spr.kiosk_id IS NULL
                  AND spr.paper_type_code = pt.code AND spr.color_mode = m.color_mode
                  AND spr.print_sides = 'single' AND spr.effective_from <= NOW()
                ORDER BY spr.effective_from DESC LIMIT 1) AS shop_price,
              (SELECT spr.price_per_page FROM shop_price_rules spr
                WHERE $2::uuid IS NOT NULL AND spr.kiosk_id = $2::uuid
                  AND spr.paper_type_code = pt.code AND spr.color_mode = m.color_mode
                  AND spr.print_sides = 'single' AND spr.effective_from <= NOW()
                ORDER BY spr.effective_from DESC LIMIT 1) AS kiosk_price,
              (SELECT spr.price_per_page FROM shop_price_rules spr
                WHERE spr.organization_id = $1 AND spr.kiosk_id IS NULL
                  AND spr.paper_type_code = pt.code AND spr.color_mode = m.color_mode
                  AND spr.print_sides = 'double' AND spr.effective_from <= NOW()
                ORDER BY spr.effective_from DESC LIMIT 1) AS shop_double_price,
              (SELECT spr.price_per_page FROM shop_price_rules spr
                WHERE $2::uuid IS NOT NULL AND spr.kiosk_id = $2::uuid
                  AND spr.paper_type_code = pt.code AND spr.color_mode = m.color_mode
                  AND spr.print_sides = 'double' AND spr.effective_from <= NOW()
                ORDER BY spr.effective_from DESC LIMIT 1) AS kiosk_double_price
         FROM paper_types pt
         CROSS JOIN (VALUES ('bw'), ('color')) AS m(color_mode)
        WHERE pt.active
        ORDER BY pt.sort_order, m.color_mode`,
      [organizationId, kioskId]
    );

    return result.rows.map((r) => ({
      paperType: r.paper_type_code,
      label: r.label,
      paperSize: r.paper_size,
      finish: r.finish,
      colorMode: r.color_mode,
      shopPrice: r.shop_price === null ? null : Number(r.shop_price),
      kioskPrice: r.kiosk_price === null ? null : Number(r.kiosk_price),
      shopDoublePrice: r.shop_double_price === null ? null : Number(r.shop_double_price),
      kioskDoublePrice: r.kiosk_double_price === null ? null : Number(r.kiosk_double_price),
    }));
  }

  private async currentRates(
    client: Pick<PoolClient, 'query'>,
    organizationId: string,
    kioskId: string | null
  ): Promise<
    Array<{ paperType: string; colorMode: string; printSides: string; pricePerPage: number }>
  > {
    const result = await client.query<{
      paper_type_code: string;
      color_mode: string;
      print_sides: string;
      price_per_page: string | number;
    }>(
      `SELECT DISTINCT ON (paper_type_code, color_mode, print_sides)
              paper_type_code, color_mode, print_sides, price_per_page
         FROM shop_price_rules
        WHERE organization_id = $1 AND kiosk_id IS NOT DISTINCT FROM $2 AND effective_from <= NOW()
        ORDER BY paper_type_code, color_mode, print_sides, effective_from DESC`,
      [organizationId, kioskId]
    );
    return result.rows.map((r) => ({
      paperType: r.paper_type_code,
      colorMode: r.color_mode,
      printSides: r.print_sides,
      pricePerPage: Number(r.price_per_page),
    }));
  }
}

export const pricingRuleService = new PricingRuleService();
