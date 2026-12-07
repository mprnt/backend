/**
 * Payment account per partner: MPRNT's Razorpay account or the shop's own.
 *
 * Real PostgreSQL. A shop's refund is checked against a spy on the Razorpay client, so no
 * request leaves the process. Runs only when TEST_DATABASE_URL is set and names a test database.
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import env from '../../src/config/environment';
import { RefundService } from '../../src/services/refundService';
import { OrganizationService } from '../../src/services/organizationService';
import { RazorpayService } from '../../src/services/razorpayService';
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

const SHOP_KEY_ID = 'rzp_test_shopkey12345';
const SHOP_KEY_SECRET = 'shop-secret-value-987';

suiteFor()('payment account per partner (real database)', () => {
  let pool: Pool;

  // The keys here are made up; Razorpay is not called. Acceptance is checked separately.
  beforeAll(() => {
    jest.spyOn(RazorpayService.prototype, 'verifyCredentials').mockResolvedValue(undefined);
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });
  let adapter: Database;
  let organizations: OrganizationService;
  let savedKey: string | null;

  beforeAll(async () => {
    savedKey = env.security.payout_encryption_key;
    env.security.payout_encryption_key = Buffer.alloc(32, 7).toString('base64');

    pool = new Pool({ connectionString: DB_URL });
    adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    organizations = new OrganizationService(adapter);
  });

  afterAll(async () => {
    env.security.payout_encryption_key = savedKey;
    await pool.end();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await pool.query(`TRUNCATE payment_refunds, payment_transactions, payment_orders, payments,
        print_physical_evidence, print_attempts, print_queue, print_jobs, documents,
        print_sessions, printer_paper_loadouts, shop_price_rules, printers, kiosks
        RESTART IDENTITY CASCADE`);
  });

  /** A shop with the given payment mode, and a kiosk belonging to it. */
  async function shop(mode: 'platform' | 'shop') {
    const org = await organizations.create({ name: `Shop ${mode}`, paymentMode: mode });
    const k = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name, organization_id)
       VALUES ($1, 'Test', 'Kiosk', $2) RETURNING id`,
      [`K${randomUUID().slice(0, 6)}`, org.id]
    );
    return { orgId: org.id, kioskId: k.rows[0].id };
  }

  /** A paid, queued job whose order was taken on the given account. */
  async function paidJob(args: {
    orgId: string;
    kioskId: string;
    collectedBy: 'platform' | 'shop';
  }) {
    const s = await pool.query<{ id: string }>(
      `INSERT INTO print_sessions (session_id, kiosk_id) VALUES ($1, $2) RETURNING id`,
      [`S-${randomUUID().replace(/-/g, '').slice(0, 16)}`, args.kioskId]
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
       VALUES ($1, $2, $3, $4, 'bw', 2, 2, 4, 'queued', 'paid', NOW(), 'A4_PLAIN', NOW() + interval '15 minutes')
       RETURNING id`,
      [s.rows[0].id, d.rows[0].id, args.kioskId, args.orgId]
    );
    const jobId = j.rows[0].id;
    await pool.query(
      `INSERT INTO print_queue (job_id, status, max_retries) VALUES ($1, 'queued', 3)`,
      [jobId]
    );
    const orderId = `order_${randomUUID().slice(0, 12)}`;
    const paymentId = `pay_${randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT INTO payment_orders (job_id, order_id, amount, status, collected_by, organization_id)
       VALUES ($1, $2, 4, 'paid', $3, $4)`,
      [jobId, orderId, args.collectedBy, args.collectedBy === 'shop' ? args.orgId : null]
    );
    await pool.query(
      `INSERT INTO payment_transactions (order_id, payment_id, amount, currency, status)
       VALUES ($1, $2, 4, 'INR', 'captured')`,
      [orderId, paymentId]
    );
    return { jobId };
  }

  /** Refund service with no injected gateway, so the real account routing is exercised. */
  const refunds = () => new RefundService(adapter);

  describe('creating a partner', () => {
    it('stores the payment mode and nothing connected yet', async () => {
      const org = await organizations.create({ name: 'Shop on own account', paymentMode: 'shop' });

      expect(org.paymentMode).toBe('shop');
      expect(org.razorpayKeyId).toBeNull();
      expect(org.razorpayConnectedAt).toBeNull();
    });
  });

  describe('a shop’s own Razorpay keys', () => {
    it('stores the secret encrypted, returns it only to the payment flow, and never on the partner record', async () => {
      const org = await organizations.create({ name: 'Keys shop', paymentMode: 'shop' });

      const updated = await organizations.setRazorpayKeys(org.id, {
        keyId: SHOP_KEY_ID,
        keySecret: SHOP_KEY_SECRET,
      });
      expect(updated.razorpayKeyId).toBe(SHOP_KEY_ID);
      expect(JSON.stringify(updated)).not.toContain(SHOP_KEY_SECRET);

      const raw = await pool.query<{ razorpay_key_secret_enc: string }>(
        `SELECT razorpay_key_secret_enc FROM organizations WHERE id = $1`,
        [org.id]
      );
      expect(raw.rows[0].razorpay_key_secret_enc).not.toContain(SHOP_KEY_SECRET);

      await expect(organizations.getRazorpayCredentials(org.id)).resolves.toEqual({
        keyId: SHOP_KEY_ID,
        keySecret: SHOP_KEY_SECRET,
      });
    });

    it('clearing the keys leaves no credentials to use', async () => {
      const org = await organizations.create({ name: 'Clear keys', paymentMode: 'shop' });
      await organizations.setRazorpayKeys(org.id, {
        keyId: SHOP_KEY_ID,
        keySecret: SHOP_KEY_SECRET,
      });

      await organizations.setRazorpayKeys(org.id, null);

      await expect(organizations.getRazorpayCredentials(org.id)).resolves.toBeNull();
    });
  });

  describe('who may refund', () => {
    it('a super admin cannot refund a payment taken on the shop’s own account', async () => {
      const { orgId, kioskId } = await shop('shop');
      const { jobId } = await paidJob({ orgId, kioskId, collectedBy: 'shop' });

      await expect(
        refunds().refundJob({ jobId, reason: 'x', tenantId: null, requestedBy: null })
      ).rejects.toMatchObject({ statusCode: 403, code: 'SHOP_COLLECTS_REFUNDS' });
    });

    it('a shop cannot refund a payment taken on MPRNT’s account', async () => {
      const { orgId, kioskId } = await shop('platform');
      const { jobId } = await paidJob({ orgId, kioskId, collectedBy: 'platform' });

      await expect(
        refunds().refundJob({ jobId, reason: 'x', tenantId: orgId, requestedBy: null })
      ).rejects.toMatchObject({ statusCode: 403, code: 'PLATFORM_COLLECTS_REFUNDS' });
    });

    it('a shop refund with no connected account is refused before any gateway call', async () => {
      const { orgId, kioskId } = await shop('shop');
      const { jobId } = await paidJob({ orgId, kioskId, collectedBy: 'shop' });
      const spy = jest.spyOn(RazorpayService.prototype, 'refundPayment');

      await expect(
        refunds().refundJob({ jobId, reason: 'x', tenantId: orgId, requestedBy: null })
      ).rejects.toMatchObject({ statusCode: 409, code: 'SHOP_RAZORPAY_NOT_CONNECTED' });
      expect(spy).not.toHaveBeenCalled();
    });

    it('a shop refund goes through the shop’s own key, not MPRNT’s', async () => {
      const { orgId, kioskId } = await shop('shop');
      await organizations.setRazorpayKeys(orgId, {
        keyId: SHOP_KEY_ID,
        keySecret: SHOP_KEY_SECRET,
      });
      const { jobId } = await paidJob({ orgId, kioskId, collectedBy: 'shop' });
      const spy = jest.spyOn(RazorpayService.prototype, 'refundPayment').mockResolvedValue({
        refundId: 'rfnd_shop_1',
        paymentId: 'pay_x',
        amount: 4,
        currency: 'INR',
        status: 'processed',
      });

      const result = await refunds().refundJob({
        jobId,
        reason: 'x',
        tenantId: orgId,
        requestedBy: null,
      });

      expect(result.refundId).toBe('rfnd_shop_1');
      expect(spy).toHaveBeenCalledTimes(1);
      const usedKey = (spy.mock.contexts[0] as unknown as { apiKey: string }).apiKey;
      expect(usedKey).toBe(SHOP_KEY_ID);
    });
  });
});
