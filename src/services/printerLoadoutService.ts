import type { PoolClient } from 'pg';
import { Database, db } from '../config/database';
import { AppError } from '../utils/errors';
import { auditService, ActorScope } from './auditService';

export interface PrinterLoadout {
  paperTypeCode: string;
  label: string;
  paperSize: string;
  finish: string;
  enabled: boolean;
}

interface LoadoutRow {
  paper_type_code: string;
  label: string;
  paper_size: string;
  finish: string;
  enabled: boolean;
}

export interface ShopPrinter {
  id: string;
  name: string;
  status: string;
  kioskId: string;
  kioskCode: string;
  kioskName: string;
  supportsColor: boolean;
  supportsDoubleSided: boolean;
  maxCopies: number;
}

interface ShopPrinterRow {
  id: string;
  name: string;
  status: string;
  kiosk_id: string;
  kiosk_code: string;
  kiosk_name: string;
  supports_color: boolean;
  supports_double_sided: boolean;
  max_copies: number;
}

interface PrinterOwnerRow {
  id: string;
  organization_id: string | null;
}

interface CatalogueCodeRow {
  code: string;
}

/**
 * Shop-declared loadouts: which paper types each printer has loaded.
 *
 * The printer never writes here. Routing (queueService.pollQueue) reads the
 * enabled rows. Turning a loadout off does not touch jobs already queued for
 * it: they stay queued until the shop reloads that paper or they reach their
 * print deadline and are refunded.
 */
export class PrinterLoadoutService {
  constructor(private database: Database = db) {}

  /** Every live printer at the shop's kiosks, with what it can do. */
  async listPrinters(organizationId: string): Promise<ShopPrinter[]> {
    const result = await this.database.query<ShopPrinterRow>(
      `SELECT p.id, p.name, p.status, p.supports_color, p.supports_double_sided, p.max_copies,
              k.id AS kiosk_id, k.kiosk_id AS kiosk_code, k.name AS kiosk_name
         FROM printers p
         JOIN kiosks k ON k.id = p.kiosk_id
        WHERE k.organization_id = $1 AND p.revoked_at IS NULL
        ORDER BY k.name, p.name`,
      [organizationId]
    );
    return result.rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      kioskId: r.kiosk_id,
      kioskCode: r.kiosk_code,
      kioskName: r.kiosk_name,
      supportsColor: r.supports_color,
      supportsDoubleSided: r.supports_double_sided,
      maxCopies: r.max_copies,
    }));
  }

  /**
   * All active catalogue types with this printer's state for each.
   * `organizationId` null means platform scope; otherwise the printer must
   * belong to that organisation, and a miss is reported as not found.
   */
  async getForPrinter(
    printerUuid: string,
    organizationId: string | null
  ): Promise<PrinterLoadout[]> {
    await this.assertPrinterVisible(printerUuid, organizationId);

    const result = await this.database.query<LoadoutRow>(
      `SELECT pt.code AS paper_type_code, pt.label, pt.paper_size, pt.finish,
              COALESCE(ppl.enabled, false) AS enabled
         FROM paper_types pt
         LEFT JOIN printer_paper_loadouts ppl
           ON ppl.paper_type_code = pt.code AND ppl.printer_id = $1
        WHERE pt.active
        ORDER BY pt.sort_order`,
      [printerUuid]
    );

    return result.rows.map((r) => ({
      paperTypeCode: r.paper_type_code,
      label: r.label,
      paperSize: r.paper_size,
      finish: r.finish,
      enabled: r.enabled,
    }));
  }

  /**
   * Replace the printer's enabled loadouts with exactly `paperTypeCodes`.
   * Every code must be an active catalogue type. The change and its audit row
   * are written in one transaction.
   */
  async setEnabled(params: {
    printerUuid: string;
    paperTypeCodes: string[];
    organizationId: string | null;
    actor: { id: string | null; scope: ActorScope };
    ipAddress?: string;
    userAgent?: string;
  }): Promise<PrinterLoadout[]> {
    const wanted = [...new Set(params.paperTypeCodes)];
    const client = await this.database.getClient();

    try {
      await client.query('BEGIN');

      await this.assertPrinterVisible(params.printerUuid, params.organizationId, client);

      if (wanted.length > 0) {
        const known = await client.query<CatalogueCodeRow>(
          `SELECT code FROM paper_types WHERE active AND code = ANY($1::text[])`,
          [wanted]
        );
        const knownSet = new Set(known.rows.map((r) => r.code));
        const unknown = wanted.filter((c) => !knownSet.has(c));
        if (unknown.length > 0) {
          throw new AppError(
            `Paper type not available: ${unknown.join(', ')}`,
            400,
            'PAPER_TYPE_NOT_AVAILABLE'
          );
        }
      }

      const before = await client.query<{ paper_type_code: string }>(
        `SELECT paper_type_code FROM printer_paper_loadouts
          WHERE printer_id = $1 AND enabled`,
        [params.printerUuid]
      );
      const beforeSet = before.rows.map((r) => r.paper_type_code).sort();

      await client.query(
        `INSERT INTO printer_paper_loadouts (printer_id, paper_type_code, enabled, updated_by, updated_at)
         SELECT $1, code, true, $3, NOW()
           FROM unnest($2::text[]) AS code
         ON CONFLICT (printer_id, paper_type_code)
         DO UPDATE SET enabled = true, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [params.printerUuid, wanted, params.actor.id]
      );

      await client.query(
        `UPDATE printer_paper_loadouts
            SET enabled = false, updated_by = $3, updated_at = NOW()
          WHERE printer_id = $1
            AND enabled
            AND NOT (paper_type_code = ANY($2::text[]))`,
        [params.printerUuid, wanted, params.actor.id]
      );

      await auditService.record(
        {
          actorId: params.actor.id,
          actorScope: params.actor.scope,
          organizationId: params.organizationId,
          action: 'printer.loadouts.updated',
          resourceType: 'printer',
          resourceId: params.printerUuid,
          details: { before: beforeSet, after: [...wanted].sort() },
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

    return this.getForPrinter(params.printerUuid, params.organizationId);
  }

  private async assertPrinterVisible(
    printerUuid: string,
    organizationId: string | null,
    client?: Pick<PoolClient, 'query'>
  ): Promise<void> {
    const sql = `SELECT p.id, k.organization_id
         FROM printers p
         JOIN kiosks k ON k.id = p.kiosk_id
        WHERE p.id = $1`;
    const result = client
      ? await client.query<PrinterOwnerRow>(sql, [printerUuid])
      : await this.database.query<PrinterOwnerRow>(sql, [printerUuid]);
    const row = result.rows[0];
    if (!row || (organizationId !== null && row.organization_id !== organizationId)) {
      throw new AppError('Printer not found', 404);
    }
  }
}

export const printerLoadoutService = new PrinterLoadoutService();
