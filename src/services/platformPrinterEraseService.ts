import { Database, PoolClient, db } from '../config/database';
import { AppError } from '../utils/errors';
import logger from '../utils/logger';
import { adminAuthService } from './adminAuthService';
import { auditService } from './auditService';
import { deleteStoredFiles } from './eraseStorage';
import { PendingItem, pendingItems } from './erasePending';

/**
 * Permanent removal of one printer, with what was printed on it: the print jobs
 * it took (and the whole session each belongs to), their payments and refunds,
 * their files, its attempts and CUPS evidence, its queue rows, heartbeats and
 * paper loadouts. The shop and its other printers stay.
 *
 * Super admins only (route-level). Each call carries a current authenticator
 * code, checked by adminAuthService.verifyStepUpCode, and the printer's ID typed
 * back. Still-open refunds and payments are listed first and do not stop it.
 *
 * Same shape as the shop erase: one transaction, rolled back on any failure, the
 * audit guard lifted for that transaction only, stored files removed after commit.
 */

const AUDIT_GUARD: readonly [table: string, trigger: string] = [
  'audit_logs',
  'trg_audit_logs_append_only',
];

const PRINTER_SETTING = 'mprnt.erase_printer_id';

export interface PrinterErasePreview {
  printerId: string;
  rows: Record<string, number>;
  storageObjects: number;
  pending: PendingItem[];
}

export interface PrinterEraseResult {
  printerId: string;
  rows: Record<string, number>;
  storageObjectsRemoved: number;
  storageObjectsFailed: number;
}

export interface ErasePrinterParams {
  /** The printer's own id (the one the Pi reports), as in the URL of its page. */
  printerId: string;
  /** Typed back by the operator. Must equal the printer's id exactly. */
  confirmPrinterId: string;
  code: string;
  adminId: string;
  ipAddress?: string;
  userAgent?: string;
}

interface PrinterRow {
  id: string;
  printer_id: string;
  organization_id: string;
  status: string;
}

interface PlanOutput {
  rows: Record<string, number>;
  storageKeys: string[];
  pending: Record<string, number>;
}

export class PlatformPrinterEraseService {
  constructor(private database: Database = db) {}

  /** What an erase would remove, with the still-open items. Removes nothing. */
  async preview(printerId: string): Promise<PrinterErasePreview> {
    const printer = await this.requirePrinter(printerId);

    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      const plan = await this.runPlan(client, printer.id);
      await client.query('ROLLBACK');

      return {
        printerId: printer.printer_id,
        rows: plan.rows,
        storageObjects: plan.storageKeys.length,
        pending: pendingItems(plan.pending),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async erase(params: ErasePrinterParams): Promise<PrinterEraseResult> {
    const printer = await this.requirePrinter(params.printerId);

    if (params.confirmPrinterId.trim() !== printer.printer_id) {
      throw new AppError(
        'The confirmation does not match this printer. Type its printer ID exactly as shown.',
        400,
        'CONFIRMATION_MISMATCH'
      );
    }

    // Outside the transaction on purpose: a failed erase must not un-consume the code.
    await adminAuthService.verifyStepUpCode({
      adminId: params.adminId,
      code: params.code,
      purpose: 'printer_erase',
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    const client = await this.database.getClient();
    let plan: PlanOutput;
    try {
      await client.query('BEGIN');
      plan = await this.runPlan(client, printer.id);

      await auditService.record(
        {
          actorId: params.adminId,
          actorScope: 'platform',
          organizationId: printer.organization_id,
          action: 'platform.printer_erased',
          resourceType: 'printer',
          // audit_logs.resource_id is a uuid: the row id, not the printer's own ID.
          resourceId: printer.id,
          details: { rows: plan.rows, storageObjects: plan.storageKeys.length },
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        client
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      logger.error('Printer erase rolled back', {
        printerId: printer.printer_id,
        adminId: params.adminId,
        error: error instanceof Error ? error.message : error,
      });
      throw error;
    } finally {
      client.release();
    }

    const storage = await deleteStoredFiles(plan.storageKeys);

    logger.warn('Printer erased by super admin', {
      printerId: printer.printer_id,
      adminId: params.adminId,
      rows: plan.rows,
      storageObjectsRemoved: storage.removed,
      storageObjectsFailed: storage.failed,
    });

    return {
      printerId: printer.printer_id,
      rows: plan.rows,
      storageObjectsRemoved: storage.removed,
      storageObjectsFailed: storage.failed,
    };
  }

  private async requirePrinter(printerId: string): Promise<PrinterRow> {
    const result = await this.database.query<PrinterRow>(
      `SELECT p.id, p.printer_id, k.organization_id, p.status
         FROM printers p
         JOIN kiosks k ON k.id = p.kiosk_id
        WHERE p.id::text = $1 OR p.printer_id = $1`,
      [printerId]
    );
    const printer = result.rows[0];
    if (!printer) throw new AppError('Printer not found', 404);
    return printer;
  }

  /**
   * The erase itself, children before parents. A printer's jobs are every job it
   * took, by queue row, attempt or CUPS evidence. Each job's session goes with it,
   * so a session is never left half-removed.
   */
  private async runPlan(client: PoolClient, printerUuid: string): Promise<PlanOutput> {
    const rows: Record<string, number> = {};
    const run = async (label: string, sql: string): Promise<void> => {
      const res = await client.query(sql);
      rows[label] = res.rowCount ?? 0;
    };

    await client.query('SELECT id FROM printers WHERE id = $1 FOR UPDATE', [printerUuid]);
    await client.query('SELECT set_config($1, $2, true)', [PRINTER_SETTING, printerUuid]);
    const pid = `current_setting('${PRINTER_SETTING}')::uuid`;

    await client.query(`ALTER TABLE ${AUDIT_GUARD[0]} DISABLE TRIGGER ${AUDIT_GUARD[1]}`);

    // ---- Id sets -----------------------------------------------------------
    await client.query(`CREATE TEMP TABLE erase_pjobs ON COMMIT DROP AS
      SELECT job_id AS id FROM print_queue WHERE printer_id = ${pid} OR last_printer_id = ${pid}
      UNION
      SELECT job_id AS id FROM print_attempts WHERE printer_id = ${pid}
      UNION
      SELECT job_id AS id FROM print_physical_evidence WHERE printer_id = ${pid}`);
    await client.query(`CREATE TEMP TABLE erase_psessions ON COMMIT DROP AS
      SELECT DISTINCT session_id AS id FROM print_jobs
       WHERE id IN (SELECT id FROM erase_pjobs) AND session_id IS NOT NULL`);
    await client.query(`CREATE TEMP TABLE erase_jobs ON COMMIT DROP AS
      SELECT id FROM print_jobs
       WHERE id IN (SELECT id FROM erase_pjobs)
          OR session_id IN (SELECT id FROM erase_psessions)`);
    await client.query(`CREATE TEMP TABLE erase_sessions ON COMMIT DROP AS
      SELECT id FROM print_sessions WHERE id IN (SELECT id FROM erase_psessions)`);
    await client.query(`CREATE TEMP TABLE erase_orders ON COMMIT DROP AS
      SELECT order_id FROM payment_orders WHERE job_id IN (SELECT id FROM erase_jobs)`);

    // ---- Stored files: collected now, deleted after commit ------------------
    const keyResult = await client.query<{ key: string }>(`
      SELECT s3_key AS key FROM documents
       WHERE session_id IN (SELECT id FROM erase_sessions) AND s3_key IS NOT NULL
      UNION
      SELECT s3_key AS key FROM session_source_files
       WHERE session_id IN (SELECT id FROM erase_sessions) AND s3_key IS NOT NULL`);
    const storageKeys = keyResult.rows.map((r) => r.key);

    // ---- Still open: counted before anything is removed ---------------------
    const pendingResult = await client.query<Record<string, number>>(`
      SELECT
        (SELECT COUNT(*) FROM payment_refunds
          WHERE job_id IN (SELECT id FROM erase_jobs) AND status NOT IN ('processed', 'failed'))::int AS pending_refunds,
        (SELECT COUNT(*) FROM payment_orders
          WHERE order_id IN (SELECT order_id FROM erase_orders) AND status IN ('created', 'attempted', 'pending'))::int AS pending_payments,
        (SELECT COUNT(*) FROM print_queue
          WHERE job_id IN (SELECT id FROM erase_jobs) AND status IN ('queued', 'assigned', 'printing'))::int AS open_prints,
        0::int AS unpaid_billing,
        0::int AS unpaid_subscription,
        (SELECT COUNT(*) FROM printers
          WHERE id = ${pid} AND status IN ('online', 'busy'))::int AS printers_online`);
    const pending: Record<string, number> = { ...pendingResult.rows[0] };

    // ---- Records of the printer's work, children first ----------------------
    await run(
      'analytics_events',
      'DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM erase_sessions)'
    );
    await run(
      'payment_refunds',
      'DELETE FROM payment_refunds WHERE job_id IN (SELECT id FROM erase_jobs)'
    );
    await run(
      'payment_transactions',
      'DELETE FROM payment_transactions WHERE order_id IN (SELECT order_id FROM erase_orders)'
    );
    await run(
      'payment_orders',
      'DELETE FROM payment_orders WHERE order_id IN (SELECT order_id FROM erase_orders)'
    );
    await run(
      'payments',
      `DELETE FROM payments
        WHERE print_job_id IN (SELECT id FROM erase_jobs)
           OR session_id IN (SELECT id FROM erase_sessions)`
    );
    await run('print_queue', 'DELETE FROM print_queue WHERE job_id IN (SELECT id FROM erase_jobs)');
    await run(
      'print_physical_evidence',
      'DELETE FROM print_physical_evidence WHERE job_id IN (SELECT id FROM erase_jobs)'
    );
    await run(
      'print_attempts',
      'DELETE FROM print_attempts WHERE job_id IN (SELECT id FROM erase_jobs)'
    );
    await run(
      'session_source_files',
      'DELETE FROM session_source_files WHERE session_id IN (SELECT id FROM erase_sessions)'
    );
    await run('print_jobs', 'DELETE FROM print_jobs WHERE id IN (SELECT id FROM erase_jobs)');
    await run(
      'documents',
      'DELETE FROM documents WHERE session_id IN (SELECT id FROM erase_sessions)'
    );
    await run(
      'print_sessions',
      'DELETE FROM print_sessions WHERE id IN (SELECT id FROM erase_sessions)'
    );

    // ---- The printer itself -------------------------------------------------
    // Queue rows that stay (for other printers' work) keep their job; only the pointer goes.
    await run(
      'print_queue_printer_refs_cleared',
      `UPDATE print_queue SET printer_id = NULL WHERE printer_id = ${pid}`
    );
    await run(
      'print_queue_last_printer_refs_cleared',
      `UPDATE print_queue SET last_printer_id = NULL WHERE last_printer_id = ${pid}`
    );
    await run('printer_heartbeats', `DELETE FROM printer_heartbeats WHERE printer_id = ${pid}`);
    await run(
      'printer_paper_loadouts',
      `DELETE FROM printer_paper_loadouts WHERE printer_id = ${pid}`
    );

    // Audit rows about this printer. The tombstone written after commit is the one that stays.
    await run(
      'audit_logs',
      `DELETE FROM audit_logs WHERE resource_type = 'printer' AND resource_id = ${pid}`
    );

    await run('printers', `DELETE FROM printers WHERE id = ${pid}`);

    await client.query(`ALTER TABLE ${AUDIT_GUARD[0]} ENABLE TRIGGER ${AUDIT_GUARD[1]}`);

    return { rows, storageKeys, pending };
  }
}

export const platformPrinterEraseService = new PlatformPrinterEraseService();
