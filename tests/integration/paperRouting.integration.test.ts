/**
 * Paper types, loadouts, prices and offers — against a real PostgreSQL.
 *
 * Runs only when TEST_DATABASE_URL is set, and only against a database whose name
 * contains "test". The schema must already be migrated (migrations/*.ts, then *.sql).
 *
 *   TEST_DATABASE_URL=postgresql://…/mprnt_test npx jest tests/integration --coverage=false
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { QueueService } from '../../src/services/queueService';
import { SubscriptionService } from '../../src/services/subscriptionService';
import { PricingService } from '../../src/services/pricingService';
import { KioskOfferService } from '../../src/services/kioskOfferService';
import { PrinterLoadoutService } from '../../src/services/printerLoadoutService';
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

const CAPS = {
  supportsColor: true,
  supportsDoubleSided: true,
  maxCopies: 50,
  supportedPaperSizes: ['a4'],
};

suiteFor()('paper types, loadouts and prices (real database)', () => {
  let pool: Pool;
  let adapter: Database;
  let queue: QueueService;
  let pricing: PricingService;
  let offers: KioskOfferService;
  let loadouts: PrinterLoadoutService;
  let kioskId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await pool.query(`ALTER TABLE documents
        ADD COLUMN IF NOT EXISTS s3_key TEXT,
        ADD COLUMN IF NOT EXISTS file_type TEXT,
        ADD COLUMN IF NOT EXISTS file_size_bytes BIGINT`);
    adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    queue = new QueueService(adapter, new SubscriptionService(adapter));
    pricing = new PricingService(adapter);
    offers = new KioskOfferService(adapter, new PricingService(adapter));
    loadouts = new PrinterLoadoutService(adapter);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    // paper_types is the seeded catalogue and is kept.
    await pool.query(`TRUNCATE print_physical_evidence, print_attempts, print_queue,
        print_jobs, documents, print_sessions, printer_paper_loadouts, shop_price_rules,
        printers, kiosks RESTART IDENTITY CASCADE`);
    const k = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name) VALUES ('SGPS001', 'Test', 'Test kiosk') RETURNING id`
    );
    kioskId = k.rows[0].id;
  });

  async function printer(
    label: string,
    opts: { color?: boolean; duplex?: boolean; maxCopies?: number } = {}
  ) {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO printers (printer_id, kiosk_id, name, status, supports_color,
              supports_double_sided, max_copies, supported_paper_sizes, last_heartbeat)
       VALUES ($1, $2, $1, 'online', $3, $4, $5, ARRAY['a4'], NOW())
       RETURNING id`,
      [label, kioskId, opts.color ?? true, opts.duplex ?? true, opts.maxCopies ?? 50]
    );
    return r.rows[0].id;
  }

  async function loadout(printerUuid: string, code: string, enabled = true) {
    await pool.query(
      `INSERT INTO printer_paper_loadouts (printer_id, paper_type_code, enabled)
       VALUES ($1, $2, $3)
       ON CONFLICT (printer_id, paper_type_code) DO UPDATE SET enabled = EXCLUDED.enabled`,
      [printerUuid, code, enabled]
    );
  }

  /** A paid, queued job for the test kiosk. */
  async function job(opts: {
    paperType: string;
    colorMode?: 'bw' | 'color';
    copies?: number;
    sides?: 'single' | 'double';
  }) {
    const s = await pool.query<{ id: string }>(
      `INSERT INTO print_sessions (session_id) VALUES ($1) RETURNING id`,
      [`S-${randomUUID().replace(/-/g, '').slice(0, 16)}`]
    );
    const d = await pool.query<{ id: string }>(
      `INSERT INTO documents (session_id, original_filename, page_count, s3_key, file_type, file_size_bytes)
       VALUES ($1, 'r.pdf', 3, 'k/r.pdf', 'application/pdf', 1000)
       RETURNING id`,
      [s.rows[0].id]
    );
    const j = await pool.query<{ id: string }>(
      `INSERT INTO print_jobs (session_id, document_id, kiosk_id, color_mode, copies,
              page_range, print_sides, paper_size, paper_type_code, orientation, total_pages,
              base_price_per_page, total_amount, status, payment_status,
              paid_at, queued_at, print_deadline_at)
       VALUES ($1, $2, $3, $4, $5, 'all', $6, 'a4', $7, 'portrait', 3,
               1, 3, 'queued', 'paid', NOW(), NOW(), NOW() + interval '15 minutes')
       RETURNING id`,
      [
        s.rows[0].id,
        d.rows[0].id,
        kioskId,
        opts.colorMode ?? 'bw',
        opts.copies ?? 1,
        opts.sides ?? 'single',
        opts.paperType,
      ]
    );
    await pool.query(
      `INSERT INTO print_queue (job_id, status, priority, queued_at, max_retries)
       VALUES ($1, 'queued', 0, NOW(), 3)`,
      [j.rows[0].id]
    );
    return j.rows[0].id;
  }

  const poll = (printerUuid: string) =>
    queue.pollQueue({ printerId: printerUuid, printerUuid, capabilities: CAPS });

  describe('routing matches the exact paper type', () => {
    it('a glossy job is not given to a printer that only has plain paper', async () => {
      const plain = await printer('PLAIN');
      const glossy = await printer('GLOSSY');
      await loadout(plain, 'A4_PLAIN');
      await loadout(glossy, 'A4_GLOSSY');
      const j = await job({ paperType: 'A4_GLOSSY' });

      expect(await poll(plain)).toBeNull();
      expect((await poll(glossy))?.jobId).toBe(j);
    });

    it('a colour job is not given to a black-and-white printer, even with the paper loaded', async () => {
      const bwOnly = await printer('BW', { color: false });
      const colour = await printer('COLOUR', { color: true });
      await loadout(bwOnly, 'A4_GLOSSY');
      await loadout(colour, 'A4_GLOSSY');
      const j = await job({ paperType: 'A4_GLOSSY', colorMode: 'color' });

      expect(await poll(bwOnly)).toBeNull();
      expect((await poll(colour))?.jobId).toBe(j);
    });

    it('copies above the printer limit stay queued for a printer that can do them', async () => {
      const small = await printer('SMALL', { maxCopies: 5 });
      const big = await printer('BIG', { maxCopies: 50 });
      await loadout(small, 'A4_PLAIN');
      await loadout(big, 'A4_PLAIN');
      const j = await job({ paperType: 'A4_PLAIN', copies: 8 });

      expect(await poll(small)).toBeNull();
      expect((await poll(big))?.jobId).toBe(j);
    });

    it('a job whose paper is only on a disabled loadout is not handed out', async () => {
      const p = await printer('OFF');
      await loadout(p, 'A4_GLOSSY', false);
      const j = await job({ paperType: 'A4_GLOSSY' });

      expect(await poll(p)).toBeNull();
      const row = await pool.query(`SELECT status FROM print_queue WHERE job_id = $1`, [j]);
      expect(row.rows[0].status).toBe('queued');
    });

    it('a printer that is already holding a job keeps it after its paper is turned off', async () => {
      const p = await printer('HOLDER');
      await loadout(p, 'A4_PLAIN');
      const j = await job({ paperType: 'A4_PLAIN' });
      expect((await poll(p))?.jobId).toBe(j);

      await loadout(p, 'A4_PLAIN', false);

      expect((await poll(p))?.jobId).toBe(j);
    });
  });

  describe('offers and prices', () => {
    it('offers only priced combinations a printer at the kiosk can take', async () => {
      const p = await printer('OFFER', { color: true });
      await loadout(p, 'A4_PLAIN');
      await loadout(p, 'A4_GLOSSY');
      await pool.query(
        `INSERT INTO shop_price_rules (paper_type_code, color_mode, price_per_page)
         VALUES ('A4_PLAIN', 'bw', 2), ('A4_PLAIN', 'color', 5)`
      );

      const list = await offers.getOffers(kioskId);

      expect(list.map((o) => `${o.paperType}/${o.colorMode}`)).toEqual([
        'A4_PLAIN/bw',
        'A4_PLAIN/color',
      ]);
      expect(list.find((o) => o.colorMode === 'color')?.pricePerPage).toBe(5);
    });

    it('a kiosk price overrides the platform price for the same paper and colour', async () => {
      await pool.query(
        `INSERT INTO shop_price_rules (paper_type_code, color_mode, price_per_page)
         VALUES ('A4_PLAIN', 'bw', 2)`
      );
      const org = await pool.query<{ id: string }>(
        `INSERT INTO organizations (name, slug, status) VALUES ('Test shop', $1, 'active') RETURNING id`,
        [`test-shop-${randomUUID().slice(0, 8)}`]
      );
      await pool.query(`UPDATE kiosks SET organization_id = $1 WHERE id = $2`, [
        org.rows[0].id,
        kioskId,
      ]);
      await pool.query(
        `INSERT INTO shop_price_rules (organization_id, kiosk_id, paper_type_code, color_mode, price_per_page)
         VALUES ($1, $2, 'A4_PLAIN', 'bw', 3)`,
        [org.rows[0].id, kioskId]
      );

      expect(await pricing.resolveTiers('A4_PLAIN', 'bw', kioskId)).toEqual([
        { minUnits: 1, pricePerUnit: 3 },
      ]);
      expect(await pricing.resolveTiers('A4_PLAIN', 'bw', undefined)).toEqual([
        { minUnits: 1, pricePerUnit: 2 },
      ]);
    });

    it('refuses a configuration no printer at the kiosk can produce', async () => {
      const bwOnly = await printer('BWONLY', { color: false });
      await loadout(bwOnly, 'A4_PLAIN');

      const client = await pool.connect();
      try {
        await expect(
          offers.assertProducible(client, kioskId, {
            paperType: 'A4_PLAIN',
            paperSize: 'a4',
            colorMode: 'color',
            printSides: 'single',
            copies: 1,
          })
        ).rejects.toMatchObject({ statusCode: 422, code: 'CONFIGURATION_NOT_AVAILABLE' });
      } finally {
        client.release();
      }
    });
  });

  describe('loadouts are shop data', () => {
    it('setting loadouts replaces the enabled set and changes what the printer is given', async () => {
      const p = await printer('SET');
      const j = await job({ paperType: 'A4_GLOSSY' });
      expect(await poll(p)).toBeNull();

      await loadouts.setEnabled({
        printerUuid: p,
        paperTypeCodes: ['A4_GLOSSY'],
        organizationId: null,
        actor: { id: null, scope: 'platform' },
      });
      expect((await poll(p))?.jobId).toBe(j);

      const after = await loadouts.setEnabled({
        printerUuid: p,
        paperTypeCodes: ['A4_PLAIN'],
        organizationId: null,
        actor: { id: null, scope: 'platform' },
      });
      expect(after.find((l) => l.paperTypeCode === 'A4_GLOSSY')?.enabled).toBe(false);
    });

    it('an unknown or retired paper type is refused and nothing changes', async () => {
      const p = await printer('REFUSE');

      await expect(
        loadouts.setEnabled({
          printerUuid: p,
          paperTypeCodes: ['A4_PLAIN', 'LETTER_PLAIN'],
          organizationId: null,
          actor: { id: null, scope: 'platform' },
        })
      ).rejects.toBeInstanceOf(AppError);

      const rows = await pool.query(`SELECT 1 FROM printer_paper_loadouts WHERE printer_id = $1`, [
        p,
      ]);
      expect(rows.rows).toHaveLength(0);
    });
  });
});
