import { PrintJobService } from '../../src/services/printJobService';
import { pricingService } from '../../src/services/pricingService';
import { scriptedDb, Rule } from '../helpers/fakeDb';

jest.mock('../../src/config/database');
jest.mock('../../src/services/subscriptionService', () => ({
  subscriptionService: { isKioskLocked: jest.fn().mockResolvedValue(false) },
}));

const JOB = '33333333-3333-4333-8333-333333333333';

/** The catalogue as migration 028 seeds it. */
const CATALOGUE: Record<string, { code: string; paper_size: string; active: boolean }> = {
  A4_PLAIN: { code: 'A4_PLAIN', paper_size: 'a4', active: true },
  A4_GLOSSY: { code: 'A4_GLOSSY', paper_size: 'a4', active: true },
  A3_GLOSSY: { code: 'A3_GLOSSY', paper_size: 'a3', active: true },
  A3_PLAIN: { code: 'A3_PLAIN', paper_size: 'a3', active: true },
  LETTER_PLAIN: { code: 'LETTER_PLAIN', paper_size: 'letter', active: false },
};

const catalogueRule: Rule = [
  'FROM paper_types',
  (params: unknown[]) => (CATALOGUE[params[0] as string] ? [CATALOGUE[params[0] as string]] : []),
];

const jobRow = (over: Record<string, unknown> = {}) => ({
  id: JOB,
  status: 'pending',
  payment_status: 'unpaid',
  color_mode: 'color',
  copies: 1,
  page_range: 'all',
  custom_range: null,
  print_sides: 'single',
  paper_size: 'a4',
  paper_type_code: 'A4_PLAIN',
  orientation: 'portrait',
  page_count: 2,
  kiosk_id: 'k1',
  session_status: 'draft',
  session_expires_at: new Date(Date.now() + 5 * 60_000),
  ...over,
});

describe('paper types', () => {
  beforeEach(() => {
    jest.spyOn(pricingService, 'calculatePrice').mockResolvedValue({
      pricePerPage: 5,
      totalPages: 2,
      totalAmount: 10,
    } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('resolvePaperType', () => {
    const resolve = (settings: Record<string, unknown>) => {
      const db = scriptedDb([catalogueRule]);
      const service = new PrintJobService(db as never);
      return service.resolvePaperType(db.client as never, settings);
    };

    it('resolves an offered paper type code to its size', async () => {
      await expect(resolve({ paperType: 'A4_GLOSSY' })).resolves.toEqual({
        code: 'A4_GLOSSY',
        paperSize: 'a4',
      });
    });

    it('maps a bare size to that size’s plain type', async () => {
      await expect(resolve({ paperSize: 'a3' })).resolves.toEqual({
        code: 'A3_PLAIN',
        paperSize: 'a3',
      });
      await expect(resolve({})).resolves.toEqual({ code: 'A4_PLAIN', paperSize: 'a4' });
    });

    it('refuses a retired paper type such as Letter', async () => {
      await expect(resolve({ paperSize: 'letter' })).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAPER_TYPE_NOT_AVAILABLE',
      });
    });

    it('refuses an unknown code', async () => {
      await expect(resolve({ paperType: 'A2_GLOSSY' })).rejects.toMatchObject({
        code: 'PAPER_TYPE_NOT_AVAILABLE',
      });
    });

    it('refuses a size that disagrees with the chosen type', async () => {
      await expect(resolve({ paperType: 'A3_GLOSSY', paperSize: 'a4' })).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAPER_TYPE_MISMATCH',
      });
    });
  });

  describe('createPrintJob', () => {
    it('writes the paper type code and its size', async () => {
      const db = scriptedDb([
        catalogueRule,
        [
          'FROM printers p',
          [
            {
              supports_color: true,
              supports_double_sided: true,
              max_copies: 100,
              paper_type_code: 'A4_PLAIN',
            },
          ],
        ],
        ['FROM print_sessions', [{ status: 'draft', expires_at: new Date(Date.now() + 60_000) }]],
        ['FROM documents', [{ id: 'd1', page_count: 2, processed: true }]],
        ['FROM print_jobs WHERE session_id', []],
        ['INSERT INTO print_jobs', [jobRow({ paper_size: 'a3', paper_type_code: 'A3_GLOSSY' })]],
      ]);
      const service = new PrintJobService(db as never);

      await service.createPrintJob({
        sessionId: 's1',
        documentId: 'd1',
        kioskId: 'k1',
        settings: {
          colorMode: 'color',
          copies: 1,
          pageRange: 'all',
          printSides: 'single',
          orientation: 'portrait',
          paperType: 'A3_GLOSSY',
        },
      });

      const params = db.sqlFor('INSERT INTO print_jobs')[0].params;
      expect(params).toContain('A3_GLOSSY');
      expect(params).toContain('a3');
    });
  });

  describe('updateSettings', () => {
    it('changing only the paper type replaces the old size rather than clashing with it', async () => {
      const db = scriptedDb([
        catalogueRule,
        [
          'FROM printers p',
          [
            {
              supports_color: true,
              supports_double_sided: true,
              max_copies: 100,
              paper_type_code: 'A4_PLAIN',
            },
          ],
        ],
        ['FROM print_jobs pj', [jobRow()]],
        ['UPDATE print_jobs', [jobRow({ paper_size: 'a3', paper_type_code: 'A3_GLOSSY' })]],
      ]);
      const service = new PrintJobService(db as never);

      await service.updateSettings({ jobId: JOB, settings: { paperType: 'A3_GLOSSY' } });

      const params = db.sqlFor('UPDATE print_jobs')[0].params;
      expect(params).toContain('A3_GLOSSY');
      expect(params).toContain('a3');
    });

    it('a mismatched size and type in an update is refused', async () => {
      const db = scriptedDb([catalogueRule, ['FROM print_jobs pj', [jobRow()]]]);
      const service = new PrintJobService(db as never);

      await expect(
        service.updateSettings({
          jobId: JOB,
          settings: { paperType: 'A3_GLOSSY', paperSize: 'a4' },
        })
      ).rejects.toMatchObject({ code: 'PAPER_TYPE_MISMATCH' });
      expect(db.sqlFor('UPDATE print_jobs')).toHaveLength(0);
    });
  });
});
