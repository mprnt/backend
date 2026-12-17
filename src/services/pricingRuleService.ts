import { Database, db } from '../config/database';
import { AppError } from '../utils/errors';
import type { PoolClient } from 'pg';
import { auditService, ActorScope } from './auditService';
import { PriceTier, latestTierSets, sortTiers, validateTierSet } from './priceTiers';

/** One band of one rate: from `minUnits` units, each unit costs `pricePerPage`. */
export interface PriceRate {
  paperType: string;
  colorMode: 'bw' | 'color';
  /** Defaults to single-sided. A double-sided unit is a physical sheet. */
  printSides?: 'single' | 'double';
  /** The band this row starts at. Defaults to 1. */
  minUnits?: number;
  pricePerPage: number;
}

export interface SetPriceRulesParams {
  organizationId: string;
  /** Null sets the shop-wide prices; a kiosk id sets an override for that point. */
  kioskId?: string | null;
  rates: PriceRate[];
  actor: { id: string | null; scope: ActorScope };
  ipAddress?: string;
  userAgent?: string;
}

/** One price as it is in force now: a band of one paper type, colour and sides. */
export interface CurrentRate {
  paperType: string;
  colorMode: 'bw' | 'color';
  printSides: 'single' | 'double';
  minUnits: number;
  pricePerPage: number;
}

/**
 * One paper type in one colour mode, with every band the shop has set for it.
 * An empty list means nothing is set at that level.
 */
export interface PriceGridRow {
  paperType: string;
  label: string;
  paperSize: string;
  finish: string;
  colorMode: 'bw' | 'color';
  /** Shop-wide single-sided bands, cheapest first. */
  shopTiers: PriceTier[];
  /** This QR point's single-sided bands, or empty when it uses the shop-wide bands. */
  kioskTiers: PriceTier[];
  /** Shop-wide double-sided bands (per sheet), or empty. */
  shopDoubleTiers: PriceTier[];
  /** This QR point's double-sided bands (per sheet), or empty. */
  kioskDoubleTiers: PriceTier[];
}

interface StoredRateRow {
  kiosk_id: string | null;
  paper_type_code: string;
  color_mode: 'bw' | 'color';
  print_sides: 'single' | 'double';
  min_units: number;
  price_per_page: string | number;
  effective_from: Date;
}

interface GridPaperRow {
  code: string;
  label: string;
  paper_size: string;
  finish: string;
}

const groupKeyOf = (kioskId: string | null, paper: string, colour: string, sides: string): string =>
  `${kioskId ?? 'shop'}|${paper}|${colour}|${sides}`;

/**
 * Shop price rules per paper type, colour and sides. A set of bands is saved as a
 * whole: every change inserts new rows effective now, so a quote already shown cannot
 * move, and the audit trail keeps the old bands.
 */
export class PricingRuleService {
  constructor(private database: Database = db) {}

  /**
   * Write the band sets named in one transaction, with one audit row describing the whole
   * change. A set replaces the set in force for its paper type, colour and sides; sets not
   * named are left as they are. Every paper type must be active and a kiosk must belong to
   * the shop. Any refusal writes nothing.
   */
  async setRates(params: SetPriceRulesParams): Promise<void> {
    if (params.rates.length === 0) {
      throw new AppError('No rates to save', 400, 'NO_RATES');
    }

    const groups = new Map<
      string,
      {
        paperType: string;
        colorMode: 'bw' | 'color';
        printSides: 'single' | 'double';
        tiers: PriceTier[];
      }
    >();
    for (const rate of params.rates) {
      const sides = rate.printSides ?? 'single';
      const key = groupKeyOf(null, rate.paperType, rate.colorMode, sides);
      let group = groups.get(key);
      if (!group) {
        group = {
          paperType: rate.paperType,
          colorMode: rate.colorMode,
          printSides: sides,
          tiers: [],
        };
        groups.set(key, group);
      }
      group.tiers.push({ minUnits: rate.minUnits ?? 1, pricePerUnit: rate.pricePerPage });
    }
    for (const group of groups.values()) {
      validateTierSet(
        group.tiers,
        `${group.paperType} ${group.colorMode === 'bw' ? 'black and white' : 'colour'}, ${group.printSides === 'double' ? 'two sides' : 'one side'}`
      );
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

      for (const group of groups.values()) {
        for (const tier of sortTiers(group.tiers)) {
          await client.query(
            `INSERT INTO shop_price_rules
               (organization_id, kiosk_id, paper_type_code, color_mode, print_sides, min_units,
                price_per_page, effective_from, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8)`,
            [
              params.organizationId,
              params.kioskId ?? null,
              group.paperType,
              group.colorMode,
              group.printSides,
              tier.minUnits,
              tier.pricePerUnit,
              params.actor.id,
            ]
          );
        }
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
            after: [...groups.values()].flatMap((g) =>
              sortTiers(g.tiers).map((t) => ({
                paperType: g.paperType,
                colorMode: g.colorMode,
                printSides: g.printSides,
                minUnits: t.minUnits,
                pricePerPage: t.pricePerUnit,
              }))
            ),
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
   * The grid a shop edits: every active paper type in each colour mode, with the bands it
   * has set shop-wide and, when a kiosk is named, that kiosk's own bands. Nothing is filled
   * in for the shop: a level with no bands is returned empty.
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

    const papers = await this.database.query<GridPaperRow>(
      `SELECT code, label, paper_size, finish FROM paper_types WHERE active ORDER BY sort_order`
    );
    const stored = await this.database.query<StoredRateRow>(
      `SELECT kiosk_id, paper_type_code, color_mode, print_sides, min_units, price_per_page, effective_from
         FROM shop_price_rules
        WHERE organization_id = $1
          AND (kiosk_id IS NULL OR kiosk_id = $2::uuid)
          AND effective_from <= NOW()`,
      [organizationId, kioskId]
    );

    const current = latestTierSets(
      stored.rows.map((r) => ({
        ...r,
        groupKey: groupKeyOf(r.kiosk_id, r.paper_type_code, r.color_mode, r.print_sides),
        effectiveFrom: r.effective_from,
      }))
    );

    const bandsFor = (
      paper: string,
      colour: string,
      sides: string,
      kiosk: string | null
    ): PriceTier[] =>
      sortTiers(
        current
          .filter(
            (r) =>
              r.paper_type_code === paper &&
              r.color_mode === colour &&
              r.print_sides === sides &&
              (r.kiosk_id ?? null) === kiosk
          )
          .map((r) => ({ minUnits: Number(r.min_units), pricePerUnit: Number(r.price_per_page) }))
      );

    const rows: PriceGridRow[] = [];
    for (const paper of papers.rows) {
      for (const colorMode of ['bw', 'color'] as const) {
        rows.push({
          paperType: paper.code,
          label: paper.label,
          paperSize: paper.paper_size,
          finish: paper.finish,
          colorMode,
          shopTiers: bandsFor(paper.code, colorMode, 'single', null),
          kioskTiers: kioskId ? bandsFor(paper.code, colorMode, 'single', kioskId) : [],
          shopDoubleTiers: bandsFor(paper.code, colorMode, 'double', null),
          kioskDoubleTiers: kioskId ? bandsFor(paper.code, colorMode, 'double', kioskId) : [],
        });
      }
    }
    return rows;
  }

  /** Every band in force at one level (shop-wide or one kiosk), for the audit trail. */
  private async currentRates(
    client: Pick<PoolClient, 'query'>,
    organizationId: string,
    kioskId: string | null
  ): Promise<CurrentRate[]> {
    const result = await client.query<StoredRateRow>(
      `SELECT kiosk_id, paper_type_code, color_mode, print_sides, min_units, price_per_page, effective_from
         FROM shop_price_rules
        WHERE organization_id = $1 AND kiosk_id IS NOT DISTINCT FROM $2 AND effective_from <= NOW()`,
      [organizationId, kioskId]
    );
    return latestTierSets(
      result.rows.map((r) => ({
        ...r,
        groupKey: groupKeyOf(r.kiosk_id, r.paper_type_code, r.color_mode, r.print_sides),
        effectiveFrom: r.effective_from,
      }))
    ).map((r) => ({
      paperType: r.paper_type_code,
      colorMode: r.color_mode,
      printSides: r.print_sides,
      minUnits: Number(r.min_units),
      pricePerPage: Number(r.price_per_page),
    }));
  }
}

export const pricingRuleService = new PricingRuleService();
