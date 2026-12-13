/**
 * Cash at the counter, against real PostgreSQL. Runs only when TEST_DATABASE_URL names a test
 * database. Printer producibility is stubbed here; the staging run exercises the real printers.
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { Database } from '../../src/config/database';
import { CashPaymentService } from '../../src/services/cashPaymentService';
import { cashApprovalEvents, CashApprovalEvent } from '../../src/services/cashApprovalEvents';
import { PaymentService } from '../../src/services/paymentService';

const DB_URL = process.env.TEST_DATABASE_URL;

function suiteFor(): jest.Describe {
  if (!DB_URL) return describe.skip;
  const name = new URL(DB_URL).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run: "${name}" is not a test database`);
  }
  return describe;
}

interface Fixture {
  orgId: string;
  jobId: string;
  sessionId: string;
}

suiteFor()('cash payments (real database)', () => {
  let pool: Pool;
  let service: CashPaymentService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    service = new CashPaymentService(adapter);
    // Both checks ask whether some printer at the kiosk can print the job. No printers exist here.
    jest
      .spyOn(
        PaymentService.prototype as unknown as { jobIsProducible: () => Promise<boolean> },
        'jobIsProducible'
      )
      .mockResolvedValue(true);
    await cashApprovalEvents.start(DB_URL!);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await cashApprovalEvents.stop();
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE payment_orders, payment_transactions, print_queue, print_jobs, documents,
                session_source_files, print_sessions, kiosks RESTART IDENTITY CASCADE`
    );
  });

  /** One shop with one kiosk, one session and one pending job priced at `amount`. */
  async function fixture(
    opts: { cashEnabled?: boolean; maxAmount?: number; amount?: number; slug?: string } = {}
  ): Promise<Fixture> {
    const org = await pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug, cash_enabled, cash_max_amount)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [
        'Shri Ganesh Photo',
        `${opts.slug ?? 'shri-ganesh'}-${randomUUID().slice(0, 8)}`,
        opts.cashEnabled ?? true,
        opts.maxAmount ?? 500,
      ]
    );
    const orgId = org.rows[0].id;
    const kiosk = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name, organization_id)
       VALUES ($1, 'Test', 'Counter kiosk', $2) RETURNING id`,
      [`K${randomUUID().slice(0, 6)}`, orgId]
    );
    const session = await pool.query<{ id: string; session_id: string }>(
      `INSERT INTO print_sessions (session_id, kiosk_id, status, expires_at)
       VALUES ($1, $2, 'active', NOW() + interval '1 hour') RETURNING id, session_id`,
      [`S-${randomUUID().replace(/-/g, '').slice(0, 16)}`, kiosk.rows[0].id]
    );
    const doc = await pool.query<{ id: string }>(
      `INSERT INTO documents (id, session_id, original_filename, file_type, file_size_bytes, s3_key, page_count, processed)
       VALUES ($1, $2, 'notes.pdf', 'application/pdf', 1000, $3, 2, true) RETURNING id`,
      [randomUUID(), session.rows[0].id, `key-${randomUUID()}`]
    );
    const amount = opts.amount ?? 8;
    const job = await pool.query<{ id: string }>(
      `INSERT INTO print_jobs (
         session_id, document_id, kiosk_id, organization_id, color_mode, page_range, copies,
         orientation, paper_size, paper_type_code, print_sides, base_price_per_page,
         total_pages, total_amount, status, payment_status
       ) VALUES ($1, $2, $3, $4, 'bw', 'all', 1, 'portrait', 'a4', 'A4_PLAIN', 'single', 4, 2, $5, 'pending', 'unpaid')
       RETURNING id`,
      [session.rows[0].id, doc.rows[0].id, kiosk.rows[0].id, orgId, amount]
    );
    return { orgId, jobId: job.rows[0].id, sessionId: session.rows[0].id };
  }

  async function orderRow(orderId: string) {
    const r = await pool.query<{
      status: string;
      decided_by: string | null;
      reject_reason: string | null;
      expires_at: Date;
      order_code: string;
    }>(
      `SELECT status, decided_by, reject_reason, expires_at, order_code FROM payment_orders WHERE order_id = $1`,
      [orderId]
    );
    return r.rows[0];
  }

  async function jobRow(jobId: string) {
    const r = await pool.query<{ status: string; payment_status: string }>(
      `SELECT status, payment_status FROM print_jobs WHERE id = $1`,
      [jobId]
    );
    return r.rows[0];
  }

  it('creates a waiting order with a short code and a 10 minute window, and tells the shop', async () => {
    const fx = await fixture({ slug: 'shri-ganesh' });
    const events: CashApprovalEvent[] = [];
    const unsubscribe = cashApprovalEvents.subscribe(fx.orgId, (e) => events.push(e));

    const order = await service.createOrder(fx.jobId);
    await new Promise((r) => setTimeout(r, 150));
    unsubscribe();

    expect(order.status).toBe('awaiting_approval');
    expect(order.orderCode).toMatch(/^[A-Z]{2}-[A-HJ-NP-Z2-9]{4}$/);
    const minutesLeft = (new Date(order.expiresAt).getTime() - Date.now()) / 60000;
    expect(minutesLeft).toBeGreaterThan(9);
    expect(minutesLeft).toBeLessThanOrEqual(10.1);
    expect(events.map((e) => e.event)).toContain('created');
    expect(events.find((e) => e.event === 'created')?.orderCode).toBe(order.orderCode);
  });

  it('gives the same waiting order back if the customer asks again', async () => {
    const fx = await fixture();
    const first = await service.createOrder(fx.jobId);
    const again = await service.createOrder(fx.jobId);
    expect(again.orderId).toBe(first.orderId);
    expect(again.orderCode).toBe(first.orderCode);
  });

  it('refuses cash when the shop has not turned it on', async () => {
    const fx = await fixture({ cashEnabled: false });
    await expect(service.createOrder(fx.jobId)).rejects.toMatchObject({
      code: 'CASH_NOT_ENABLED',
      statusCode: 400,
    });
  });

  it('refuses cash above the shop limit', async () => {
    const fx = await fixture({ maxAmount: 500, amount: 501 });
    await expect(service.createOrder(fx.jobId)).rejects.toMatchObject({
      code: 'CASH_LIMIT',
      statusCode: 400,
    });
  });

  it('approval queues the job exactly like an online payment and records who approved it', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);

    const result = await service.approve({
      orderId: order.orderId,
      organizationId: fx.orgId,
      staffId: 'staff-1',
    });

    expect(result.status).toBe('captured');
    expect((await orderRow(order.orderId)).status).toBe('captured');
    expect((await orderRow(order.orderId)).decided_by).toBe('staff-1');
    const job = await jobRow(fx.jobId);
    expect(job).toEqual({ status: 'queued', payment_status: 'paid' });
    const queued = await pool.query(`SELECT 1 FROM print_queue WHERE job_id = $1`, [fx.jobId]);
    expect(queued.rows).toHaveLength(1);
    const tx = await pool.query<{ method: string; status: string }>(
      `SELECT method, status FROM payment_transactions WHERE order_id = $1`,
      [order.orderId]
    );
    expect(tx.rows).toEqual([{ method: 'cash', status: 'captured' }]);
  });

  it('a second approval of the same order is refused, and nothing is paid twice', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);
    await service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 'a' });

    await expect(
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 'b' })
    ).rejects.toMatchObject({ code: 'CASH_ALREADY_HANDLED', statusCode: 409 });

    const tx = await pool.query(`SELECT 1 FROM payment_transactions WHERE order_id = $1`, [
      order.orderId,
    ]);
    expect(tx.rows).toHaveLength(1);
  });

  it('two staff approving at the same moment: exactly one succeeds', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);

    const outcomes = await Promise.allSettled([
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 'x' }),
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 'y' }),
    ]);

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const failed = outcomes.find((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(failed?.reason).toMatchObject({ code: 'CASH_ALREADY_HANDLED' });
    const queued = await pool.query(`SELECT 1 FROM print_queue WHERE job_id = $1`, [fx.jobId]);
    expect(queued.rows).toHaveLength(1);
  });

  it('a rejected order cannot be approved afterwards, and the customer may pay online', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);

    const rejected = await service.reject({
      orderId: order.orderId,
      organizationId: fx.orgId,
      staffId: 'staff-2',
      reason: 'Counter did not get the cash',
    });
    expect(rejected.status).toBe('rejected');
    const row = await orderRow(order.orderId);
    expect(row.reject_reason).toBe('Counter did not get the cash');
    expect(row.decided_by).toBe('staff-2');

    await expect(
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 'staff-2' })
    ).rejects.toMatchObject({ code: 'CASH_ALREADY_HANDLED' });
    expect((await jobRow(fx.jobId)).payment_status).toBe('unpaid');
  });

  it('another shop cannot see or approve this order', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);
    const other = await pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`,
      ['Other shop', `other-${randomUUID().slice(0, 8)}`]
    );

    await expect(
      service.approve({
        orderId: order.orderId,
        organizationId: other.rows[0].id,
        staffId: 'intruder',
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect((await orderRow(order.orderId)).status).toBe('awaiting_approval');
  });

  it('the customer can leave the waiting screen; cancelling again is harmless', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);

    expect(await service.cancel(order.orderId)).toEqual({ status: 'cancelled' });
    expect(await service.cancel(order.orderId)).toEqual({ status: 'cancelled' });
    await expect(
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 's' })
    ).rejects.toMatchObject({ code: 'CASH_ALREADY_HANDLED' });
  });

  it('a cancelled order does not stop the customer ordering again', async () => {
    const fx = await fixture();
    const first = await service.createOrder(fx.jobId);
    await service.cancel(first.orderId);
    const second = await service.createOrder(fx.jobId);
    expect(second.orderId).not.toBe(first.orderId);
    expect(second.status).toBe('awaiting_approval');
  });

  it('an order whose time has run out is closed by the sweep and cannot be approved', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);
    await pool.query(
      `UPDATE payment_orders SET expires_at = NOW() - interval '1 minute' WHERE order_id = $1`,
      [order.orderId]
    );

    expect(await service.expireStale()).toBe(1);
    expect((await orderRow(order.orderId)).status).toBe('expired');

    await expect(
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 's' })
    ).rejects.toMatchObject({ code: 'CASH_ALREADY_HANDLED' });
  });

  it('approving after the window has passed closes the order and says so', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);
    await pool.query(
      `UPDATE payment_orders SET expires_at = NOW() - interval '1 minute' WHERE order_id = $1`,
      [order.orderId]
    );

    await expect(
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 's' })
    ).rejects.toMatchObject({ code: 'CASH_EXPIRED', statusCode: 409 });
    expect((await orderRow(order.orderId)).status).toBe('expired');
    expect((await jobRow(fx.jobId)).payment_status).toBe('unpaid');
  });

  it('a session that has ended cannot be printed, so approval closes the order', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);
    // The session has been closed (expired by the sweep or by the customer).
    await pool.query(`UPDATE print_sessions SET status = 'expired' WHERE id = $1`, [fx.sessionId]);

    await expect(
      service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 's' })
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect((await orderRow(order.orderId)).status).toBe('expired');
  });

  it('the shop approval screen gets the waiting orders and the recent decisions', async () => {
    const fx = await fixture();
    const waiting = await service.createOrder(fx.jobId);
    const listed = await service.listForShop(fx.orgId);

    expect(listed.waiting.map((w) => w.orderCode)).toEqual([waiting.orderCode]);
    expect(listed.waiting[0]).toMatchObject({
      amount: 8,
      pages: 2,
      copies: 1,
      fileLabel: 'notes.pdf',
    });

    await service.approve({
      orderId: waiting.orderId,
      organizationId: fx.orgId,
      staffId: 'staff-9',
    });
    const after = await service.listForShop(fx.orgId);
    expect(after.waiting).toHaveLength(0);
    expect(after.recent[0]).toMatchObject({ status: 'captured', decidedBy: 'staff-9' });
  });

  it('approval reaches a subscribed shop screen over the live channel', async () => {
    const fx = await fixture();
    const order = await service.createOrder(fx.jobId);
    const seen = new Promise<CashApprovalEvent>((resolve) => {
      const stop = cashApprovalEvents.subscribe(fx.orgId, (e) => {
        if (e.event === 'approved') {
          stop();
          resolve(e);
        }
      });
    });

    await service.approve({ orderId: order.orderId, organizationId: fx.orgId, staffId: 'live' });

    await expect(seen).resolves.toMatchObject({
      orderId: order.orderId,
      orderCode: order.orderCode,
      event: 'approved',
    });
  });
});
