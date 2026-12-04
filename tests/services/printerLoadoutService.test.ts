import { PrinterLoadoutService } from '../../src/services/printerLoadoutService';
import { scriptedDb, Rule } from '../helpers/fakeDb';

jest.mock('../../src/config/database');

const PRINTER = '44444444-4444-4444-8444-444444444444';

const printerOwner: Rule = ['FROM printers p', [{ id: PRINTER, organization_id: 'org-a' }]];

const knownCodes: Rule = [
  'FROM paper_types WHERE active AND code',
  (params: unknown[]) =>
    (params[0] as string[])
      .filter((c) => ['A4_PLAIN', 'A4_GLOSSY', 'A3_PLAIN'].includes(c))
      .map((code) => ({ code })),
];

describe('PrinterLoadoutService', () => {
  describe('getForPrinter', () => {
    it('lists every active catalogue type with its enabled state', async () => {
      const db = scriptedDb([
        printerOwner,
        [
          'pt.code AS paper_type_code',
          [
            {
              paper_type_code: 'A4_PLAIN',
              label: 'A4 plain',
              paper_size: 'a4',
              finish: 'plain',
              enabled: true,
            },
            {
              paper_type_code: 'A4_GLOSSY',
              label: 'A4 glossy',
              paper_size: 'a4',
              finish: 'glossy',
              enabled: false,
            },
          ],
        ],
      ]);
      const service = new PrinterLoadoutService(db as never);

      const list = await service.getForPrinter(PRINTER, 'org-a');

      expect(list.map((l) => [l.paperTypeCode, l.enabled])).toEqual([
        ['A4_PLAIN', true],
        ['A4_GLOSSY', false],
      ]);
    });

    it('reports another shop’s printer as not found', async () => {
      const db = scriptedDb([printerOwner]);
      const service = new PrinterLoadoutService(db as never);

      await expect(service.getForPrinter(PRINTER, 'org-b')).rejects.toMatchObject({
        statusCode: 404,
      });
    });
  });

  describe('setEnabled', () => {
    it('refuses an unknown or retired code and writes nothing', async () => {
      const db = scriptedDb([printerOwner, knownCodes]);
      const service = new PrinterLoadoutService(db as never);

      await expect(
        service.setEnabled({
          printerUuid: PRINTER,
          paperTypeCodes: ['A4_PLAIN', 'LETTER_PLAIN'],
          organizationId: 'org-a',
          actor: { id: 'u1', scope: 'shop' },
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'PAPER_TYPE_NOT_AVAILABLE' });

      expect(db.sqlFor('INSERT INTO printer_paper_loadouts')).toHaveLength(0);
      expect(db.sqlFor('UPDATE printer_paper_loadouts')).toHaveLength(0);
      expect(db.sqlFor('ROLLBACK')).toHaveLength(1);
      expect(db.sqlFor('COMMIT')).toHaveLength(0);
    });

    it('replaces the enabled set and audits it in the same transaction', async () => {
      const db = scriptedDb([
        printerOwner,
        knownCodes,
        ['SELECT paper_type_code FROM printer_paper_loadouts', [{ paper_type_code: 'A4_PLAIN' }]],
        ['INSERT INTO printer_paper_loadouts', []],
        ['UPDATE printer_paper_loadouts', []],
        ['INSERT INTO audit_logs', []],
        ['pt.code AS paper_type_code', []],
      ]);
      const service = new PrinterLoadoutService(db as never);

      await service.setEnabled({
        printerUuid: PRINTER,
        paperTypeCodes: ['A4_GLOSSY', 'A3_PLAIN'],
        organizationId: 'org-a',
        actor: { id: 'u1', scope: 'shop' },
      });

      const upsert = db.sqlFor('INSERT INTO printer_paper_loadouts')[0];
      expect(upsert.params[1]).toEqual(['A4_GLOSSY', 'A3_PLAIN']);

      const disable = db.sqlFor('UPDATE printer_paper_loadouts')[0];
      expect(disable.sql).toContain('NOT (paper_type_code = ANY');
      expect(disable.params[1]).toEqual(['A4_GLOSSY', 'A3_PLAIN']);

      const audit = db.sqlFor('INSERT INTO audit_logs')[0];
      expect(audit.params).toContain('printer.loadouts.updated');

      expect(db.sqlFor('COMMIT')).toHaveLength(1);
      expect(db.sqlFor('ROLLBACK')).toHaveLength(0);
    });
  });
});
