/**
 * Refund SQL against a real PostgreSQL. The gateway is a stub: no request leaves
 * the process. A real Razorpay test-mode refund needs a captured test payment
 * first, which is covered separately.
 *
 * Runs only when TEST_DATABASE_URL is set, and only against a database whose
 * name contains "test".
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { RefundService } from '../../src/services/refundService';
import type { Database } from '../../src/config/database';

const DB_URL = process.env.TEST_DATABASE_URL;

function suiteFor(): jest.Describe {
  if (!DB_URL) return describe.skip;
  const name = new URL(DB_URL).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run: "${name}" is not a test database`);
  }
  return describe;
}

suiteFor()('refund (real database, stub gateway)', () => {
  let pool: Pool;
  let adapter: Database;
  let refunds: RefundService;
  let gateway: { refundPayment: jest.Mock };
  let orgId: string;
  let kioskId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    gateway = {
      refundPayment: jest.fn(async (paymentId: string, amount?: number) => ({
        refundId: `rfnd_${randomUUID().slice(0, 8)}`,
        paymentId,
        amount: amount ?? 0,
        currency: 'INR',
        status: 'processed',
      })),
    };
    refunds = new RefundService(adapter, gateway);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    gateway.refundPayment.mockClear();
    await pool.query(`TRUNCATE payment_refunds, payment_transactions, payment_orders, payments,
        print_physical_evidence, print_attempts, print_queue, print_jobs, documents,
        print_sessions, printer_paper_loadouts, shop_price_rules, printers, kiosks
        RESTART IDENTITY CASCADE`);
    const o = await pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug, status) VALUES ('Refund shop', $1, 'active') RETURNING id`,
      [`refund-${randomUUID().slice(0, 8)}`]
    );
    orgId = o.rows[0].id;
    const k = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name, organization_id)
       VALUES ('RF001', 'Test', 'Refund kiosk', $1) RETURNING id`,
      [orgId]
    );
    kioskId = k.rows[0].id;
  });

  /** A paid job with a captured payment, queued (not yet printing) by default. */
  async function paidJob(opts: { queueStatus?: string; jobStatus?: string } = {}) {
    const s = await pool.query<{ id: string }>(
      `INSERT INTO print_sessions (session_id, kiosk_id) VALUES ($1, $2) RETURNING id`,
      [`S-${randomUUID().replace(/-/g, '').slice(0, 16)}`, kioskId]
    );
    const d = await pool.query<{ id: string }>(
      `INSERT INTO documents (session_id, original_filename, file_size_bytes, file_type, s3_key, page_count)
       VALUES ($1, 'r.pdf', 100, 'application/pdf', 'p', 2) RETURNING id`,
      [s.rows[0].id]
    );
    const j = await pool.query<{ id: string }>(
      `INSERT INTO print_jobs (session_id, document_id, kiosk_id, organization_id, color_mode,
              base_price_per_page, total_pages, total_amount, status, payment_status, paid_at,
              paper_type_code, print_deadline_at)
       VALUES ($1, $2, $3, $4, 'bw', 2, 2, 4, $5, 'paid', NOW(), 'A4_PLAIN', NOW() + interval '15 minutes')
       RETURNING id`,
      [s.rows[0].id, d.rows[0].id, kioskId, orgId, opts.jobStatus ?? 'queued']
    );
    const jobId = j.rows[0].id;
    await pool.query(`INSERT INTO print_queue (job_id, status, max_retries) VALUES ($1, $2, 3)`, [
      jobId,
      opts.queueStatus ?? 'queued',
    ]);
    const orderId = `order_${randomUUID().slice(0, 12)}`;
    const paymentId = `pay_${randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT INTO payment_orders (job_id, order_id, amount, status) VALUES ($1, $2, 4, 'paid')`,
      [jobId, orderId]
    );
    await pool.query(
      `INSERT INTO payment_transactions (order_id, payment_id, amount, currency, status)
       VALUES ($1, $2, 4, 'INR', 'captured')`,
      [orderId, paymentId]
    );
    return { jobId, orderId, paymentId };
  }

  it('refunds a paid job that has not printed: job, queue and order are updated', async () => {
    const { jobId, orderId, paymentId } = await paidJob();

    const result = await refunds.refundJob({
      jobId,
      reason: 'printer offline',
      tenantId: orgId,
      requestedBy: null,
    });

    expect(gateway.refundPayment).toHaveBeenCalledTimes(1);
    expect(gateway.refundPayment).toHaveBeenCalledWith(paymentId, 4, { job_id: jobId });
    expect(result).toMatchObject({ jobId, paymentId, orderId, amount: 4, alreadyRefunded: false });

    const job = await pool.query(
      `SELECT status, payment_status, error_message FROM print_jobs WHERE id = $1`,
      [jobId]
    );
    expect(job.rows[0]).toMatchObject({ status: 'cancelled', payment_status: 'refunded' });
    expect(job.rows[0].error_message).toBe('Refunded: printer offline');

    const queue = await pool.query(`SELECT status FROM print_queue WHERE job_id = $1`, [jobId]);
    expect(queue.rows[0].status).toBe('cancelled');

    const order = await pool.query(`SELECT status FROM payment_orders WHERE order_id = $1`, [
      orderId,
    ]);
    expect(order.rows[0].status).toBe('refunded');

    const stored = await pool.query(
      `SELECT count(*)::int AS n FROM payment_refunds WHERE job_id = $1`,
      [jobId]
    );
    expect(stored.rows[0].n).toBe(1);
  });

  it('a repeat call returns the stored refund and does not call the gateway again', async () => {
    const { jobId } = await paidJob();
    const first = await refunds.refundJob({
      jobId,
      reason: 'x',
      tenantId: orgId,
      requestedBy: null,
    });
    const second = await refunds.refundJob({
      jobId,
      reason: 'x',
      tenantId: orgId,
      requestedBy: null,
    });

    expect(gateway.refundPayment).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ refundId: first.refundId, alreadyRefunded: true });
  });

  it('refuses a job whose queue entry is already printing, without calling the gateway', async () => {
    const { jobId } = await paidJob({ queueStatus: 'printing', jobStatus: 'printing' });

    await expect(
      refunds.refundJob({ jobId, reason: 'x', tenantId: orgId, requestedBy: null })
    ).rejects.toMatchObject({ statusCode: 409, code: 'NOT_REFUNDABLE' });
    expect(gateway.refundPayment).not.toHaveBeenCalled();
  });

  it('a gateway failure records nothing and leaves the job paid', async () => {
    const { jobId } = await paidJob();
    gateway.refundPayment.mockRejectedValueOnce(new Error('network down'));

    await expect(
      refunds.refundJob({ jobId, reason: 'x', tenantId: orgId, requestedBy: null })
    ).rejects.toMatchObject({ statusCode: 502, code: 'REFUND_FAILED' });

    const job = await pool.query(`SELECT payment_status, status FROM print_jobs WHERE id = $1`, [
      jobId,
    ]);
    expect(job.rows[0]).toMatchObject({ payment_status: 'paid', status: 'queued' });
    const stored = await pool.query(
      `SELECT count(*)::int AS n FROM payment_refunds WHERE job_id = $1`,
      [jobId]
    );
    expect(stored.rows[0].n).toBe(0);
  });

  it("another shop's job is not found", async () => {
    const { jobId } = await paidJob();
    const other = await pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug, status) VALUES ('Other', $1, 'active') RETURNING id`,
      [`other-${randomUUID().slice(0, 8)}`]
    );

    await expect(
      refunds.refundJob({ jobId, reason: 'x', tenantId: other.rows[0].id, requestedBy: null })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(gateway.refundPayment).not.toHaveBeenCalled();
  });
});
