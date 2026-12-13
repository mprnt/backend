import crypto from 'crypto';
import { Database, PoolClient, db } from '../config/database';
import { AppError } from '../utils/errors';
import logger from '../utils/logger';
import { paymentService, CLOSED_ORDER_STATUSES } from './paymentService';
import { sourceBundleService, BUNDLE_FILENAME } from './sourceBundleService';
import { publishCashEvent, CashApprovalEvent } from './cashApprovalEvents';
import { websocketService } from './websocketService';
import { PaymentStatus } from '../types/payment';

/**
 * Cash at the counter. The customer pays the shop in cash and a staff login at the shop
 * approves it. The shop keeps the cash; MPRNT never holds it, and no gateway is involved.
 *
 * A cash order moves one way: awaiting_approval → captured (approved), rejected, cancelled
 * or expired. Each move happens under a row lock with a conditional check, so two staff
 * approving the same order cannot both succeed.
 */

export const CASH_WINDOW_MINUTES = 10;

// Without 0, O, 1 and I, so a code read aloud or copied by hand is unambiguous.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface CashOrderView {
  orderId: string;
  orderCode: string;
  amount: number;
  status: PaymentStatus;
  expiresAt: string;
  pages: number;
  copies: number;
  kioskId: string;
  kioskName: string | null;
}

export interface CashWaitingItem {
  orderId: string;
  orderCode: string;
  status: PaymentStatus;
  amount: number;
  pages: number;
  copies: number;
  kioskId: string;
  kioskName: string | null;
  fileLabel: string;
  createdAt: string;
  expiresAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  rejectReason: string | null;
}

interface JobRow {
  id: string;
  total_amount: string;
  total_pages: number;
  copies: number;
  status: string;
  payment_status: string;
  document_id: string | null;
  organization_id: string | null;
  kiosk_uuid: string;
  kiosk_code: string;
  kiosk_name: string | null;
  session_status: string;
  session_expires_at: Date;
  cash_enabled: boolean | null;
  cash_max_amount: string | null;
  slug: string | null;
}

interface CashOrderRow {
  order_id: string;
  job_id: string;
  organization_id: string | null;
  status: string;
  amount: string;
  order_code: string | null;
  expires_at: Date | null;
  document_id: string | null;
  job_status: string;
  session_status: string;
  session_expires_at: Date;
  session_id: string;
}

/** A short code from the shop's name, e.g. SG-7K3Q. Unique within the shop. */
export function makeOrderCode(slug: string | null): string {
  const prefix =
    (slug ?? '')
      .replace(/[^a-z]/gi, '')
      .slice(0, 2)
      .toUpperCase() || 'MP';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return `${prefix}-${suffix}`;
}

function sessionIsOver(sessionStatus: string, sessionExpiresAt: Date): boolean {
  return (
    ['expired', 'complete', 'error'].includes(sessionStatus) ||
    new Date(sessionExpiresAt) < new Date()
  );
}

export class CashPaymentService {
  constructor(private database: Database = db) {}

  /** The customer chose cash. Creates the waiting order; no money moves yet. */
  async createOrder(jobId: string): Promise<CashOrderView> {
    // A merged bundle must exist before a shop can approve it for printing.
    const bundle = await this.database.query<{ id: string }>(
      `SELECT d.id FROM print_jobs pj
         JOIN documents d ON d.id = pj.document_id
        WHERE pj.id = $1 AND d.original_filename = $2`,
      [jobId, BUNDLE_FILENAME]
    );
    if (bundle.rows.length > 0) {
      await sourceBundleService.ensureBuilt(bundle.rows[0].id);
    }

    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');

      const jobResult = await client.query<JobRow>(
        `SELECT pj.id, pj.total_amount, pj.total_pages, pj.copies, pj.status, pj.payment_status,
                pj.document_id, pj.organization_id,
                k.id AS kiosk_uuid, k.kiosk_id AS kiosk_code, k.name AS kiosk_name,
                ps.status AS session_status, ps.expires_at AS session_expires_at,
                o.cash_enabled, o.cash_max_amount, o.slug
           FROM print_jobs pj
           JOIN print_sessions ps ON ps.id = pj.session_id
           JOIN kiosks k ON k.id = pj.kiosk_id
           LEFT JOIN organizations o ON o.id = pj.organization_id
          WHERE pj.id = $1
          FOR UPDATE OF pj`,
        [jobId]
      );
      if (jobResult.rows.length === 0) {
        throw new AppError('Print job not found', 404);
      }
      const job = jobResult.rows[0];

      if (job.status !== 'pending') {
        throw new AppError(`Cannot create payment for job with status: ${job.status}`, 400);
      }
      if (job.payment_status === 'paid') {
        throw new AppError('Payment already completed for this job', 400);
      }
      if (sessionIsOver(job.session_status, job.session_expires_at)) {
        throw new AppError(
          'This session has expired. Scan the kiosk QR code to start again.',
          410,
          'SESSION_EXPIRED'
        );
      }
      if (!job.document_id) {
        throw new AppError(
          'The uploaded document is no longer available. Upload it again in a new session.',
          409,
          'DOCUMENT_MISSING'
        );
      }
      if (!job.organization_id || !job.cash_enabled) {
        throw new AppError(
          'This shop does not take cash. Please pay online.',
          400,
          'CASH_NOT_ENABLED'
        );
      }
      const maxAmount = Number(job.cash_max_amount);
      const amount = Number(job.total_amount);
      if (amount > maxAmount) {
        throw new AppError(
          `Cash is only taken for orders up to ₹${maxAmount}. Please pay online.`,
          400,
          'CASH_LIMIT'
        );
      }

      // Waiting orders are open; closed ones are not. Resume a waiting cash order if one exists.
      const existing = await client.query<{
        order_id: string;
        method: string;
        status: string;
        expires_at: Date;
        order_code: string;
        amount: string;
        kiosk_uuid: string;
        kiosk_code: string;
        kiosk_name: string | null;
        total_pages: number;
        copies: number;
        created_at: Date;
      }>(
        `SELECT po.order_id, po.method, po.status, po.expires_at, po.order_code, po.amount,
                pj.kiosk_id AS kiosk_uuid, k.kiosk_id AS kiosk_code, k.name AS kiosk_name,
                pj.total_pages, pj.copies, po.created_at
           FROM payment_orders po
           JOIN print_jobs pj ON pj.id = po.job_id
           JOIN kiosks k ON k.id = pj.kiosk_id
          WHERE po.job_id = $1 AND NOT (po.status = ANY($2::text[]))`,
        [jobId, CLOSED_ORDER_STATUSES]
      );
      for (const open of existing.rows) {
        if (
          open.method === 'cash' &&
          open.status === 'awaiting_approval' &&
          new Date(open.expires_at) > new Date()
        ) {
          await client.query('COMMIT');
          return {
            orderId: open.order_id,
            orderCode: open.order_code,
            amount: Number(open.amount),
            status: 'awaiting_approval',
            expiresAt: new Date(open.expires_at).toISOString(),
            pages: open.total_pages,
            copies: open.copies,
            kioskId: open.kiosk_code,
            kioskName: open.kiosk_name,
          };
        }
        if (open.status === 'awaiting_approval') {
          // Its window has passed but the sweep has not run yet: close it now.
          await client.query(
            `UPDATE payment_orders SET status = 'expired', updated_at = NOW() WHERE order_id = $1`,
            [open.order_id]
          );
          continue;
        }
        throw new AppError(
          'A payment order already exists for this job.',
          400,
          'PAYMENT_ORDER_EXISTS'
        );
      }

      const orderId = `cash_${crypto.randomUUID()}`;
      let orderCode = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        orderCode = makeOrderCode(job.slug);
        const taken = await client.query(
          `SELECT 1 FROM payment_orders WHERE organization_id = $1 AND order_code = $2`,
          [job.organization_id, orderCode]
        );
        if (taken.rows.length === 0) break;
      }

      const inserted = await client.query<{ expires_at: Date }>(
        `INSERT INTO payment_orders (
           id, job_id, order_id, amount, currency, status, created_at, updated_at,
           collected_by, organization_id, method, order_code, expires_at
         ) VALUES (
           $1, $2, $3, $4, 'INR', 'awaiting_approval', NOW(), NOW(),
           'shop', $5, 'cash', $6, NOW() + make_interval(mins => $7)
         )
         RETURNING expires_at`,
        [
          crypto.randomUUID(),
          jobId,
          orderId,
          amount,
          job.organization_id,
          orderCode,
          CASH_WINDOW_MINUTES,
        ]
      );

      await publishCashEvent(client, {
        organizationId: job.organization_id,
        orderId,
        orderCode,
        event: 'created',
      });
      await client.query('COMMIT');

      logger.info('Cash order waiting for approval', { orderId, orderCode, jobId });

      return {
        orderId,
        orderCode,
        amount,
        status: 'awaiting_approval',
        expiresAt: new Date(inserted.rows[0].expires_at).toISOString(),
        pages: job.total_pages,
        copies: job.copies,
        kioskId: job.kiosk_code,
        kioskName: job.kiosk_name,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((error as { code?: string }).code === '23505') {
        throw new AppError('Please try again in a moment.', 409, 'CASH_CODE_BUSY');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Locks a cash order and its job and session. A shop only ever sees its own orders, so an
   * order from another shop reads as not found.
   */
  private async lockOrder(
    client: PoolClient,
    orderId: string,
    organizationId: string | null
  ): Promise<CashOrderRow> {
    const result = await client.query<CashOrderRow>(
      `SELECT po.order_id, po.job_id, po.organization_id, po.status, po.amount, po.order_code,
              po.expires_at, pj.document_id, pj.status AS job_status,
              ps.status AS session_status, ps.expires_at AS session_expires_at, ps.id AS session_id
         FROM payment_orders po
         JOIN print_jobs pj ON pj.id = po.job_id
         JOIN print_sessions ps ON ps.id = pj.session_id
        WHERE po.order_id = $1 AND po.method = 'cash'
          AND ($2::uuid IS NULL OR po.organization_id = $2::uuid)
        FOR UPDATE OF po, pj`,
      [orderId, organizationId]
    );
    if (result.rows.length === 0) {
      throw new AppError('Payment order not found', 404);
    }
    return result.rows[0];
  }

  /**
   * Staff approve the money as collected. Runs the same capture as an online payment, so
   * the job is queued for the printer in the same transaction, or not at all.
   */
  async approve(params: { orderId: string; organizationId: string; staffId: string }): Promise<{
    jobId: string;
    orderCode: string;
    status: PaymentStatus;
  }> {
    const client = await this.database.getClient();
    let event: CashApprovalEvent | null = null;
    let expiredReason: { code: string; message: string } | null = null;
    let jobId = '';
    let orderCode = '';
    try {
      await client.query('BEGIN');
      const order = await this.lockOrder(client, params.orderId, params.organizationId);
      jobId = order.job_id;
      orderCode = order.order_code ?? '';

      if (order.status !== 'awaiting_approval') {
        throw new AppError(`This order is already ${order.status}.`, 409, 'CASH_ALREADY_HANDLED');
      }

      const outOfTime = order.expires_at !== null && new Date(order.expires_at) <= new Date();
      if (
        outOfTime ||
        sessionIsOver(order.session_status, order.session_expires_at) ||
        !order.document_id
      ) {
        // Nothing can print any more: close the order and say why.
        expiredReason = outOfTime
          ? {
              code: 'CASH_EXPIRED',
              message: 'This order has expired. Ask the customer to pay again.',
            }
          : {
              code: 'SESSION_EXPIRED',
              message: 'The customer’s session has ended, so this order cannot be printed.',
            };
        await client.query(
          `UPDATE payment_orders SET status = 'expired', decided_by = $2, decided_at = NOW(), updated_at = NOW() WHERE order_id = $1`,
          [params.orderId, params.staffId]
        );
        event = {
          organizationId: params.organizationId,
          orderId: params.orderId,
          orderCode,
          event: 'expired',
        };
        await publishCashEvent(client, event);
        await client.query('COMMIT');
      } else {
        if (!(await paymentService.jobIsProducibleFor(client, order.job_id))) {
          throw new AppError(
            'No printer at this kiosk can print this job right now. Reject it, and the customer can pay online.',
            409,
            'CASH_NOT_PRODUCIBLE'
          );
        }

        const outcome = await paymentService.captureForCash(client, {
          orderId: params.orderId,
          paymentId: `cash_${params.orderId}`,
          signature: null,
          method: 'cash',
        });
        if (!outcome.queued) {
          throw new AppError(
            'This job cannot be printed as paid right now. Reject it, and the customer can pay online.',
            409,
            'CASH_NOT_QUEUED'
          );
        }

        await client.query(
          `UPDATE payment_orders SET decided_by = $2, decided_at = NOW() WHERE order_id = $1`,
          [params.orderId, params.staffId]
        );
        event = {
          organizationId: params.organizationId,
          orderId: params.orderId,
          orderCode,
          event: 'approved',
        };
        await publishCashEvent(client, event);
        await client.query('COMMIT');

        websocketService.broadcastJobStatus(outcome.jobId, 'queued', {
          paymentVerified: true,
          paidAt: new Date().toISOString(),
        });
        logger.info('Cash order approved', {
          orderId: params.orderId,
          orderCode,
          jobId,
          staffId: params.staffId,
        });
        return { jobId, orderCode, status: 'captured' };
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    // The expiry was committed above; report it to the staff member now.
    throw new AppError(expiredReason.message, 409, expiredReason.code);
  }

  /** Staff turn the order down. The customer can then pay online instead. */
  async reject(params: {
    orderId: string;
    organizationId: string;
    staffId: string;
    reason: string | null;
  }): Promise<{
    orderCode: string;
    status: PaymentStatus;
  }> {
    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      const order = await this.lockOrder(client, params.orderId, params.organizationId);
      if (order.status !== 'awaiting_approval') {
        throw new AppError(`This order is already ${order.status}.`, 409, 'CASH_ALREADY_HANDLED');
      }
      await client.query(
        `UPDATE payment_orders
            SET status = 'rejected', decided_by = $2, decided_at = NOW(), reject_reason = $3, updated_at = NOW()
          WHERE order_id = $1`,
        [params.orderId, params.staffId, params.reason]
      );
      await publishCashEvent(client, {
        organizationId: params.organizationId,
        orderId: params.orderId,
        orderCode: order.order_code ?? '',
        event: 'rejected',
      });
      await client.query('COMMIT');
      logger.info('Cash order rejected', { orderId: params.orderId, staffId: params.staffId });
      return { orderCode: order.order_code ?? '', status: 'rejected' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The customer leaves the waiting screen, or chooses to pay online instead. Only a waiting
   * order can be cancelled; any other state is returned as it is, so this is safe to repeat.
   */
  async cancel(orderId: string): Promise<{ status: PaymentStatus }> {
    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      const order = await this.lockOrder(client, orderId, null);
      if (order.status !== 'awaiting_approval') {
        await client.query('COMMIT');
        return { status: order.status as PaymentStatus };
      }
      await client.query(
        `UPDATE payment_orders SET status = 'cancelled', updated_at = NOW() WHERE order_id = $1`,
        [orderId]
      );
      await publishCashEvent(client, {
        organizationId: order.organization_id ?? '',
        orderId,
        orderCode: order.order_code ?? '',
        event: 'cancelled',
      });
      await client.query('COMMIT');
      return { status: 'cancelled' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Closes waiting orders whose time has run out. Runs with the session expiry sweep. */
  async expireStale(): Promise<number> {
    const result = await this.database.query<{ count: string }>(
      `WITH expired AS (
         UPDATE payment_orders
            SET status = 'expired', updated_at = NOW()
          WHERE method = 'cash' AND status = 'awaiting_approval' AND expires_at < NOW()
          RETURNING order_id, organization_id, order_code
       ),
       announced AS (
         SELECT pg_notify('cash_approvals', json_build_object(
                  'organizationId', organization_id,
                  'orderId', order_id,
                  'orderCode', order_code,
                  'event', 'expired')::text)
           FROM expired
       )
       SELECT COUNT(*)::text AS count FROM expired`
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  /** Whether the kiosk's shop takes cash, and the most one order may be for. */
  async cashSettingsForKiosk(kioskId: string): Promise<{ enabled: boolean; maxAmount: number }> {
    const result = await this.database.query<{ cash_enabled: boolean; cash_max_amount: string }>(
      `SELECT o.cash_enabled, o.cash_max_amount
         FROM kiosks k
         JOIN organizations o ON o.id = k.organization_id
        WHERE k.id = $1 AND o.deleted_at IS NULL`,
      [kioskId]
    );
    const row = result.rows[0];
    if (!row) return { enabled: false, maxAmount: 0 };
    return { enabled: row.cash_enabled, maxAmount: Number(row.cash_max_amount) };
  }

  /** The shop's waiting orders, and the last day's decisions, for its approval screen. */
  async listForShop(organizationId: string): Promise<{
    waiting: CashWaitingItem[];
    recent: CashWaitingItem[];
    settings: { enabled: boolean; maxAmount: number };
  }> {
    const settingsRow = await this.database.query<{
      cash_enabled: boolean;
      cash_max_amount: string;
    }>(
      `SELECT cash_enabled, cash_max_amount FROM organizations WHERE id = $1 AND deleted_at IS NULL`,
      [organizationId]
    );
    const rows = await this.database.query<{
      order_id: string;
      order_code: string | null;
      status: string;
      amount: string;
      created_at: Date;
      expires_at: Date | null;
      decided_at: Date | null;
      decided_by: string | null;
      reject_reason: string | null;
      total_pages: number;
      copies: number;
      kiosk_code: string;
      kiosk_name: string | null;
      document_name: string | null;
      source_count: string;
      is_bundle: boolean;
    }>(
      `SELECT po.order_id, po.order_code, po.status, po.amount, po.created_at, po.expires_at,
              po.decided_at, po.decided_by, po.reject_reason,
              pj.total_pages, pj.copies, k.kiosk_id AS kiosk_code, k.name AS kiosk_name,
              d.original_filename AS document_name,
              (SELECT COUNT(*)::text FROM session_source_files s WHERE s.session_id = pj.session_id) AS source_count,
              (d.original_filename = $2) AS is_bundle
         FROM payment_orders po
         JOIN print_jobs pj ON pj.id = po.job_id
         JOIN kiosks k ON k.id = pj.kiosk_id
         LEFT JOIN documents d ON d.id = pj.document_id
        WHERE po.organization_id = $1 AND po.method = 'cash'
          AND (
            (po.status = 'awaiting_approval' AND po.expires_at > NOW())
            OR po.created_at > NOW() - interval '24 hours'
          )
        ORDER BY po.created_at DESC
        LIMIT 200`,
      [organizationId, BUNDLE_FILENAME]
    );

    const items = rows.rows.map<CashWaitingItem>((r) => ({
      orderId: r.order_id,
      orderCode: r.order_code ?? '',
      status: r.status as PaymentStatus,
      amount: Number(r.amount),
      pages: r.total_pages,
      copies: r.copies,
      kioskId: r.kiosk_code,
      kioskName: r.kiosk_name,
      fileLabel: r.is_bundle ? `${Number(r.source_count)} files` : (r.document_name ?? 'Document'),
      createdAt: new Date(r.created_at).toISOString(),
      expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
      decidedBy: r.decided_by,
      rejectReason: r.reject_reason,
    }));

    return {
      waiting: items.filter((i) => i.status === 'awaiting_approval'),
      recent: items.filter((i) => i.status !== 'awaiting_approval'),
      settings: {
        enabled: settingsRow.rows[0]?.cash_enabled ?? false,
        maxAmount: Number(settingsRow.rows[0]?.cash_max_amount ?? 500),
      },
    };
  }
}

export const cashPaymentService = new CashPaymentService();
