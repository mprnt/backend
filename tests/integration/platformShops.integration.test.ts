/**
 * Platform, read-only shop views against a real PostgreSQL.
 * Runs only when TEST_DATABASE_URL is set, against a database whose name contains "test".
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { PlatformShopService } from '../../src/services/platformShopService';
import { SubscriptionService } from '../../src/services/subscriptionService';
import { AppError } from '../../src/utils/errors';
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

suiteFor()('platform shop views (real database)', () => {
  let pool: Pool;
  let service: PlatformShopService;
  let orgId: string;
  let kioskId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    service = new PlatformShopService(adapter, new SubscriptionService(adapter));
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE print_queue, print_jobs, documents, print_sessions,
        printer_paper_loadouts, shop_price_rules, printers, kiosks RESTART IDENTITY CASCADE`);
    const o = await pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug, status) VALUES ('View shop', $1, 'active') RETURNING id`,
      [`view-${randomUUID().slice(0, 8)}`]
    );
    orgId = o.rows[0].id;
    const k = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name, organization_id) VALUES ($1, 'Test', 'View kiosk', $2) RETURNING id`,
      [`VW${randomUUID().slice(0, 6)}`, orgId]
    );
    kioskId = k.rows[0].id;
  });

  async function printer(label: string, revoked = false) {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO printers (printer_id, kiosk_id, name, supports_color, supported_paper_sizes, revoked_at)
       VALUES ($1, $2, $1, true, ARRAY['a4'], CASE WHEN $3 THEN NOW() ELSE NULL END) RETURNING id`,
      [label, kioskId, revoked]
    );
    return r.rows[0].id;
  }

  it('lists shops with counts of kiosks, printers and enabled loadouts', async () => {
    const p = await printer('VIEW-P1');
    await printer('VIEW-OLD', true);
    await pool.query(
      `INSERT INTO printer_paper_loadouts (printer_id, paper_type_code, enabled) VALUES ($1, 'A4_PLAIN', true), ($1, 'A4_GLOSSY', false)`,
      [p]
    );

    const shops = await service.listShops();
    const mine = shops.find((s) => s.id === orgId);

    expect(mine).toMatchObject({ kiosks: 1, printers: 1, enabledLoadouts: 1 });
  });

  it('overview shows printers with their loadouts, current prices and scheduled prices', async () => {
    const p = await printer('VIEW-P2');
    await pool.query(
      `INSERT INTO printer_paper_loadouts (printer_id, paper_type_code, enabled) VALUES ($1, 'A4_PLAIN', true), ($1, 'A4_GLOSSY', false)`,
      [p]
    );
    await pool.query(
      `INSERT INTO shop_price_rules (organization_id, kiosk_id, paper_type_code, color_mode, price_per_page, effective_from)
       VALUES ($1, NULL, 'A4_PLAIN', 'bw', 2, NOW() - interval '1 day'),
              ($1, NULL, 'A4_PLAIN', 'bw', 3, NOW() - interval '1 hour'),
              ($1, $2, 'A4_PLAIN', 'color', 5, NOW() - interval '1 day'),
              ($1, NULL, 'A4_PLAIN', 'bw', 9, NOW() + interval '2 days')`,
      [orgId, kioskId]
    );

    const overview = await service.shopOverview(orgId);

    expect(overview.printers).toHaveLength(1);
    expect(overview.printers[0].loadouts.map((l) => [l.paperTypeCode, l.enabled]).sort()).toEqual([
      ['A4_GLOSSY', false],
      ['A4_PLAIN', true],
    ]);

    const bw = overview.currentPrices.find((x) => x.kioskId === null && x.colorMode === 'bw');
    expect(bw?.pricePerPage).toBe(3);
    expect(overview.currentPrices.find((x) => x.kioskId === kioskId)?.pricePerPage).toBe(5);
    expect(overview.scheduledPrices).toHaveLength(1);
    expect(overview.scheduledPrices[0].pricePerPage).toBe(9);
  });

  it('an unknown or erased shop is 404', async () => {
    await expect(service.shopOverview(randomUUID())).rejects.toBeInstanceOf(AppError);
    await expect(service.shopOverview(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });
});
