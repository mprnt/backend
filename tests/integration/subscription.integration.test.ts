/**
 * Monthly software subscription against a real PostgreSQL, with a stub gateway.
 * Runs only when TEST_DATABASE_URL is set, against a database whose name contains "test".
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { SubscriptionService } from '../../src/services/subscriptionService';
import type { Database } from '../../src/config/database';

const DB_URL = process.env.TEST_DATABASE_URL;

/** The same day of the month, one month ago: the bill date is today. */
function monthsAgo(months: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return d;
}

/** The shop's subscription view; fails the test if the shop is missing. */
async function viewOf(service: SubscriptionService, orgId: string, now?: Date) {
  const v = await service.read(orgId, now);
  if (!v) throw new Error('expected a subscription view for the test shop');
  return v;
}

function suiteFor(): jest.Describe {
  if (!DB_URL) return describe.skip;
  const name = new URL(DB_URL).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run: "${name}" is not a test database`);
  }
  return describe;
}

suiteFor()('monthly software subscription (real database)', () => {
  let pool: Pool;
  let service: SubscriptionService;
  let gateway: { createSubscriptionOrder: jest.Mock };
  let orgId: string;
  let kioskId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    gateway = {
      createSubscriptionOrder: jest.fn(async ({ amount }: { amount: number }) => ({
        id: randomUUID(),
        orderId: `order_sub_${randomUUID().slice(0, 10)}`,
        amount,
        currency: 'INR',
        status: 'created' as const,
        createdAt: new Date(),
      })),
    };
    service = new SubscriptionService(adapter, gateway);
  });

  afterAll(async () => {
    await pool.end();
  });

  /** A shop that joined on `joinedAt`, with one printer. */
  async function shop(joinedAt: Date) {
    const o = await pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug, status, created_at)
       VALUES ('Sub shop', $1, 'active', $2) RETURNING id`,
      [`sub-${randomUUID().slice(0, 8)}`, joinedAt]
    );
    orgId = o.rows[0].id;
    const k = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name, organization_id)
       VALUES ($1, 'Test', 'Sub kiosk', $2) RETURNING id`,
      [`SUB${randomUUID().slice(0, 6)}`, orgId]
    );
    kioskId = k.rows[0].id;
    await pool.query(
      `INSERT INTO printers (printer_id, kiosk_id, name, supported_paper_sizes)
       VALUES ($1, $2, $1, ARRAY['a4'])`,
      [`SUBP-${randomUUID().slice(0, 6)}`, kioskId]
    );
  }

  it('a shop whose bill is due starts a payment at the printer price, and a webhook marks it paid once', async () => {
    // Joined one month ago today, so today is the bill date: the bill is due.
    await shop(monthsAgo(1));

    const before = await viewOf(service, orgId);
    expect(before.state).toBe('due');
    expect(before.amount).toBe(499);

    const start = await service.startPayment(orgId);
    expect(start.amount).toBe(499);
    expect(gateway.createSubscriptionOrder).toHaveBeenCalledTimes(1);
    expect(gateway.createSubscriptionOrder.mock.calls[0][0].notes).toMatchObject({
      product: 'mprnt-subscription',
      organization_id: orgId,
    });

    const first = await service.markPaid({
      orderId: start.orderId,
      paymentId: 'pay_1',
      amountRupees: 499,
    });
    expect(first.updated).toBe(true);

    const again = await service.markPaid({
      orderId: start.orderId,
      paymentId: 'pay_1',
      amountRupees: 499,
    });
    expect(again).toMatchObject({ updated: false, reason: 'already_paid' });

    const after = await viewOf(service, orgId);
    expect(after.state).toBe('active');
    expect(after.lastPaidBillDate).toBe(before.billDate);
  });

  it('a payment with the wrong amount does not mark the bill paid', async () => {
    await shop(monthsAgo(1));
    const start = await service.startPayment(orgId);

    const wrong = await service.markPaid({
      orderId: start.orderId,
      paymentId: 'pay_x',
      amountRupees: 1,
    });
    expect(wrong).toMatchObject({ updated: false, reason: 'amount_mismatch' });
    expect((await viewOf(service, orgId)).state).toBe('due');
  });

  it('a bill six days late locks the shop, and only then', async () => {
    // Bill date is the 29th of last month, six days ago: past grace, so locked.
    const sixDaysAgo = new Date(Date.now() - 6 * 86_400_000);
    const joined = new Date(sixDaysAgo);
    joined.setMonth(joined.getMonth() - 1);
    await shop(joined);
    const view = await viewOf(service, orgId);
    expect(view.state).toBe('locked');
    expect(await service.isLocked(orgId)).toBe(true);
    expect(await service.isKioskLocked(kioskId)).toBe(true);
  });

  it('a shop with nothing due cannot start a payment', async () => {
    await shop(new Date(Date.now() - 3 * 86_400_000));
    await expect(service.startPayment(orgId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'NOTHING_DUE',
    });
  });
});
