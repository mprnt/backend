import { Database, PoolClient, db } from '../config/database';
import { AppError } from '../utils/errors';
import logger from '../utils/logger';
import { adminAuthService } from './adminAuthService';
import { auditService } from './auditService';
import { deleteStoredFiles } from './eraseStorage';
import { PendingItem, pendingItems } from './erasePending';

/**
 * Permanent removal of one shop or partner, with everything attached to it:
 * kiosks and printers, sessions and uploaded files, print jobs, payments and
 * refunds, price and revenue-split history, billing and contract records,
 * partner documents, subscriptions, audit history and its admin accounts.
 *
 * Super admins only (route-level). Every call must carry a current
 * authenticator code, checked by adminAuthService.verifyStepUpCode, and the
 * shop's slug typed back. Nothing here is reversible.
 *
 * Database side: one transaction. The append-only and immutable guards on the
 * audit, revenue-split, contract, billing-charge and partner-document tables
 * are switched off for that transaction only and switched back on before it
 * commits. Any failure rolls the whole thing back. Object storage is cleaned up
 * after the commit, since a database rollback cannot undo a file delete.
 */

/** Delete guards lifted for the duration of one erase transaction. */
const GUARD_TRIGGERS: ReadonlyArray<readonly [table: string, trigger: string]> = [
  ['audit_logs', 'trg_audit_logs_append_only'],
  ['revenue_split_terms', 'trg_revenue_split_terms_immutable'],
  ['partner_contracts', 'trg_partner_contracts_guard'],
  ['billing_charges', 'trg_billing_charges_guard'],
  ['partner_documents', 'trg_partner_documents_guard'],
];

/** Session-local setting carrying the target organization id into temp-table queries. */
const ORG_SETTING = 'mprnt.erase_org_id';

export interface ShopErasePreview {
  organizationId: string;
  /** Rows that a full erase would remove, per table. Nothing is removed by a preview. */
  rows: Record<string, number>;
  /** Stored files (documents, source files, partner documents) that would be deleted. */
  storageObjects: number;
  /** Still-open items. Listed for the operator to see; they do not stop the erase. */
  pending: PendingItem[];
}

export interface ShopEraseResult {
  organizationId: string;
  rows: Record<string, number>;
  storageObjectsRemoved: number;
  storageObjectsFailed: number;
}

export interface EraseShopParams {
  organizationId: string;
  /** The slug typed back by the super admin. Must equal the shop's slug exactly. */
  confirmSlug: string;
  /** Current authenticator code, or a recovery code. */
  code: string;
  adminId: string;
  ipAddress?: string;
  userAgent?: string;
}

interface ErasePlanOutput {
  rows: Record<string, number>;
  storageKeys: string[];
  pending: Record<string, number>;
}

export class PlatformShopEraseService {
  constructor(private database: Database = db) {}

  /**
   * Runs the full erase plan inside a transaction and rolls it back, so the
   * caller sees exactly what would be removed without removing it.
   */
  async preview(organizationId: string): Promise<ShopErasePreview> {
    await this.requireShop(organizationId);

    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      const plan = await this.runPlan(client, organizationId);
      await client.query('ROLLBACK');

      return {
        organizationId,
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

  /**
   * Erases a shop. Order of checks: the shop exists, the typed slug matches,
   * the authenticator code is accepted (this consumes the code, so it cannot be
   * replayed), then the database erase runs as one transaction, then the stored
   * files are removed.
   */
  async erase(params: EraseShopParams): Promise<ShopEraseResult> {
    const shop = await this.requireShop(params.organizationId);

    if (params.confirmSlug.trim() !== shop.slug) {
      throw new AppError(
        'The confirmation does not match this shop. Type its slug exactly as shown.',
        400,
        'CONFIRMATION_MISMATCH'
      );
    }

    // Outside the transaction on purpose: a failed erase must not un-consume the code.
    await adminAuthService.verifyStepUpCode({
      adminId: params.adminId,
      code: params.code,
      purpose: 'shop_erase',
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    const client = await this.database.getClient();
    let plan: ErasePlanOutput;
    try {
      await client.query('BEGIN');
      plan = await this.runPlan(client, params.organizationId);

      await auditService.record(
        {
          actorId: params.adminId,
          actorScope: 'platform',
          organizationId: null,
          action: 'platform.shop_erased',
          resourceType: 'organization',
          resourceId: params.organizationId,
          details: { rows: plan.rows, storageObjects: plan.storageKeys.length },
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        client
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      logger.error('Shop erase rolled back', {
        organizationId: params.organizationId,
        adminId: params.adminId,
        error: error instanceof Error ? error.message : error,
      });
      throw error;
    } finally {
      client.release();
    }

    const storage = await deleteStoredFiles(plan.storageKeys);

    logger.warn('Shop erased by super admin', {
      organizationId: params.organizationId,
      adminId: params.adminId,
      rows: plan.rows,
      storageObjectsRemoved: storage.removed,
      storageObjectsFailed: storage.failed,
    });

    return {
      organizationId: params.organizationId,
      rows: plan.rows,
      storageObjectsRemoved: storage.removed,
      storageObjectsFailed: storage.failed,
    };
  }

  private async requireShop(organizationId: string): Promise<{ id: string; slug: string }> {
    const result = await this.database.query<{ id: string; slug: string }>(
      'SELECT id, slug FROM organizations WHERE id = $1',
      [organizationId]
    );
    const shop = result.rows[0];
    if (!shop) throw new AppError('Shop not found', 404);
    return shop;
  }

  /**
   * The erase itself, children before parents. Every statement is scoped to the
   * target organization; temp tables hold the id sets so each step reads the
   * same snapshot. Runs inside a transaction opened by the caller.
   *
   * A reference this plan does not cover makes a DELETE fail with a foreign-key
   * error, which rolls everything back. That is deliberate: a partial erase is
   * worse than none.
   */
  private async runPlan(client: PoolClient, organizationId: string): Promise<ErasePlanOutput> {
    const rows: Record<string, number> = {};
    const run = async (label: string, sql: string): Promise<void> => {
      const res = await client.query(sql);
      rows[label] = res.rowCount ?? 0;
    };

    // Lock the shop so nothing is attached to it while the erase runs.
    await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
    await client.query('SELECT set_config($1, $2, true)', [ORG_SETTING, organizationId]);

    // Lift the guards for this transaction only. Each is switched back on below.
    for (const [table, trigger] of GUARD_TRIGGERS) {
      await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    }

    const org = `current_setting('${ORG_SETTING}')::uuid`;

    // ---- Id sets -----------------------------------------------------------
    await client.query(`CREATE TEMP TABLE erase_kiosks ON COMMIT DROP AS
      SELECT id FROM kiosks WHERE organization_id = ${org}`);
    await client.query(`CREATE TEMP TABLE erase_printers ON COMMIT DROP AS
      SELECT id FROM printers WHERE kiosk_id IN (SELECT id FROM erase_kiosks)`);
    await client.query(`CREATE TEMP TABLE erase_sessions ON COMMIT DROP AS
      SELECT id FROM print_sessions WHERE kiosk_id IN (SELECT id FROM erase_kiosks)`);
    await client.query(`CREATE TEMP TABLE erase_jobs ON COMMIT DROP AS
      SELECT id FROM print_jobs
       WHERE organization_id = ${org}
          OR kiosk_id IN (SELECT id FROM erase_kiosks)
          OR session_id IN (SELECT id FROM erase_sessions)`);
    await client.query(`CREATE TEMP TABLE erase_admins ON COMMIT DROP AS
      SELECT id FROM admin_users WHERE organization_id = ${org}`);
    await client.query(`CREATE TEMP TABLE erase_orders ON COMMIT DROP AS
      SELECT order_id FROM payment_orders
       WHERE organization_id = ${org}
          OR job_id IN (SELECT id FROM erase_jobs)`);
    await client.query(`CREATE TEMP TABLE erase_contracts ON COMMIT DROP AS
      SELECT id FROM partner_contracts WHERE organization_id = ${org}`);
    await client.query(`CREATE TEMP TABLE erase_drafts ON COMMIT DROP AS
      SELECT id FROM partner_onboarding_drafts
       WHERE organization_id = ${org}
          OR created_by IN (SELECT id FROM erase_admins)`);

    // ---- Stored files: collected now, deleted after commit ------------------
    const keyResult = await client.query<{ key: string }>(`
      SELECT s3_key AS key FROM documents
       WHERE session_id IN (SELECT id FROM erase_sessions) AND s3_key IS NOT NULL
      UNION
      SELECT s3_key AS key FROM session_source_files
       WHERE session_id IN (SELECT id FROM erase_sessions) AND s3_key IS NOT NULL
      UNION
      SELECT storage_key AS key FROM partner_documents
       WHERE organization_id = ${org} OR draft_id IN (SELECT id FROM erase_drafts)`);
    const storageKeys = keyResult.rows.map((r) => r.key);

    // ---- Still open: counted now, before anything is removed. Informational only.
    const pendingResult = await client.query<Record<string, number>>(`
      SELECT
        (SELECT COUNT(*) FROM payment_refunds
          WHERE job_id IN (SELECT id FROM erase_jobs) AND status NOT IN ('processed', 'failed'))::int AS pending_refunds,
        (SELECT COUNT(*) FROM payment_orders
          WHERE order_id IN (SELECT order_id FROM erase_orders) AND status IN ('created', 'attempted', 'pending'))::int AS pending_payments,
        (SELECT COUNT(*) FROM print_queue
          WHERE job_id IN (SELECT id FROM erase_jobs) AND status IN ('queued', 'assigned', 'printing'))::int AS open_prints,
        (SELECT COUNT(*) FROM billing_charges
          WHERE contract_id IN (SELECT id FROM erase_contracts) AND status = 'due')::int AS unpaid_billing,
        (SELECT COUNT(*) FROM subscription_payments
          WHERE organization_id = ${org} AND status = 'pending')::int AS unpaid_subscription,
        (SELECT COUNT(*) FROM printers
          WHERE id IN (SELECT id FROM erase_printers) AND status IN ('online', 'busy'))::int AS printers_online`);
    const pending: Record<string, number> = { ...pendingResult.rows[0] };

    // ---- Records of the shop's own activity, children first ----------------
    await run(
      'analytics_events',
      `DELETE FROM analytics_events
        WHERE kiosk_id IN (SELECT id FROM erase_kiosks)
           OR session_id IN (SELECT id FROM erase_sessions)`
    );

    // Payments. Refunds and transactions first: they reference orders, and orders reference jobs.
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

    // Subscription billing for the shop.
    await run(
      'subscription_reminders',
      `DELETE FROM subscription_reminders WHERE organization_id = ${org}`
    );
    await run(
      'subscription_payments',
      `DELETE FROM subscription_payments WHERE organization_id = ${org}`
    );

    // Printing pipeline for the shop's jobs and files.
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

    // Prices and revenue terms. revenue_split_terms must follow print_jobs (split_term_id).
    await run(
      'daily_stats',
      `DELETE FROM daily_stats
        WHERE kiosk_id IN (SELECT id FROM erase_kiosks) OR organization_id = ${org}`
    );
    await run(
      'shop_price_rules',
      `DELETE FROM shop_price_rules
        WHERE organization_id = ${org} OR kiosk_id IN (SELECT id FROM erase_kiosks)`
    );
    await run(
      'price_lists',
      `DELETE FROM price_lists
        WHERE organization_id = ${org} OR kiosk_id IN (SELECT id FROM erase_kiosks)`
    );
    await run(
      'revenue_split_terms',
      `DELETE FROM revenue_split_terms
        WHERE organization_id = ${org} OR kiosk_id IN (SELECT id FROM erase_kiosks)`
    );

    // Contract and billing history.
    await run(
      'billing_charges',
      'DELETE FROM billing_charges WHERE contract_id IN (SELECT id FROM erase_contracts)'
    );
    await run(
      'partner_contracts',
      'DELETE FROM partner_contracts WHERE id IN (SELECT id FROM erase_contracts)'
    );

    // Partner onboarding paperwork, including drafts started by this shop's admins.
    await run(
      'partner_documents',
      `DELETE FROM partner_documents
        WHERE organization_id = ${org} OR draft_id IN (SELECT id FROM erase_drafts)`
    );
    await run(
      'partner_onboarding_drafts',
      'DELETE FROM partner_onboarding_drafts WHERE id IN (SELECT id FROM erase_drafts)'
    );

    // Hardware, last: printers hang off kiosks, and jobs/attempts refer to printers.
    // Queue rows that belong to other shops but point at this shop's printers.
    // They are cleared, not deleted: the queue row is theirs, the pointer is not.
    await run(
      'print_queue_printer_refs_cleared',
      `UPDATE print_queue SET printer_id = NULL WHERE printer_id IN (SELECT id FROM erase_printers)`
    );
    await run(
      'print_queue_last_printer_refs_cleared',
      `UPDATE print_queue SET last_printer_id = NULL WHERE last_printer_id IN (SELECT id FROM erase_printers)`
    );
    await run(
      'printer_heartbeats',
      'DELETE FROM printer_heartbeats WHERE printer_id IN (SELECT id FROM erase_printers)'
    );
    await run(
      'printer_paper_loadouts',
      'DELETE FROM printer_paper_loadouts WHERE printer_id IN (SELECT id FROM erase_printers)'
    );
    await run('printers', 'DELETE FROM printers WHERE id IN (SELECT id FROM erase_printers)');
    await run('kiosks', 'DELETE FROM kiosks WHERE id IN (SELECT id FROM erase_kiosks)');

    // ---- Audit history and admin accounts ----------------------------------
    await run(
      'admin_permission_overrides',
      'DELETE FROM admin_permission_overrides WHERE admin_user_id IN (SELECT id FROM erase_admins)'
    );
    await run(
      'audit_logs',
      `DELETE FROM audit_logs
        WHERE organization_id = ${org} OR admin_user_id IN (SELECT id FROM erase_admins)`
    );

    // Rows that belong to other shops or the platform but point at this shop's
    // admins: clear the pointer so the admins can go. A reference to an admin
    // from a row that cannot be changed (billing_plan_terms) fails the DELETE
    // below, and the erase rolls back.
    const clearing: string[] = [
      'UPDATE admin_users SET created_by = NULL WHERE created_by IN (SELECT id FROM erase_admins)',
      'UPDATE organizations SET onboarded_by = NULL WHERE onboarded_by IN (SELECT id FROM erase_admins)',
      'UPDATE price_lists SET created_by = NULL WHERE created_by IN (SELECT id FROM erase_admins)',
      'UPDATE shop_price_rules SET created_by = NULL WHERE created_by IN (SELECT id FROM erase_admins)',
      'UPDATE printer_paper_loadouts SET updated_by = NULL WHERE updated_by IN (SELECT id FROM erase_admins)',
      'UPDATE partner_onboarding_drafts SET created_by = NULL WHERE created_by IN (SELECT id FROM erase_admins)',
      'UPDATE partner_onboarding_drafts SET completed_by = NULL WHERE completed_by IN (SELECT id FROM erase_admins)',
      'UPDATE admin_permission_overrides SET granted_by = NULL WHERE granted_by IN (SELECT id FROM erase_admins)',
      'UPDATE revenue_split_terms SET created_by = NULL WHERE created_by IN (SELECT id FROM erase_admins)',
      'UPDATE partner_contracts SET sold_by = NULL WHERE sold_by IN (SELECT id FROM erase_admins)',
      'UPDATE partner_contracts SET go_live_recorded_by = NULL WHERE go_live_recorded_by IN (SELECT id FROM erase_admins)',
      'UPDATE billing_charges SET settled_by = NULL WHERE settled_by IN (SELECT id FROM erase_admins)',
      'UPDATE partner_documents SET uploaded_by = NULL WHERE uploaded_by IN (SELECT id FROM erase_admins)',
    ];
    let clearedCount = 0;
    for (const sql of clearing) {
      clearedCount += (await client.query(sql)).rowCount ?? 0;
    }
    rows['references_cleared'] = clearedCount;

    await run('admin_users', `DELETE FROM admin_users WHERE organization_id = ${org}`);
    await run('organizations', `DELETE FROM organizations WHERE id = ${org}`);

    // ---- Put the guards back before anything commits -----------------------
    for (const [table, trigger] of GUARD_TRIGGERS) {
      await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }

    return { rows, storageKeys, pending };
  }
}

export const platformShopEraseService = new PlatformShopEraseService();
