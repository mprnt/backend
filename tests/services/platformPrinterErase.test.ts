/* eslint-disable @typescript-eslint/no-explicit-any */
import { PlatformPrinterEraseService } from '../../src/services/platformPrinterEraseService';
import { adminAuthService } from '../../src/services/adminAuthService';
import { auditService } from '../../src/services/auditService';
import { storageService } from '../../src/services/storageService';
import { scriptedDb } from '../helpers/fakeDb';

jest.mock('../../src/services/storageService', () => ({
  storageService: { deleteFile: jest.fn().mockResolvedValue(undefined) },
}));

const PRINTER_UUID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const PRINTER = {
  id: PRINTER_UUID,
  printer_id: 'pi-01',
  organization_id: ORG_ID,
  status: 'online',
};

function rules(extra: Array<[string, any]> = []) {
  return [
    ['FROM printers p', [PRINTER]],
    [
      'AS pending_refunds',
      [
        {
          pending_refunds: 2,
          pending_payments: 0,
          open_prints: 1,
          unpaid_billing: 0,
          unpaid_subscription: 0,
          printers_online: 1,
        },
      ],
    ],
    ...extra,
  ] as Array<[string, any]>;
}

describe('PlatformPrinterEraseService', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    (storageService.deleteFile as jest.Mock).mockClear();
    jest.spyOn(auditService, 'record').mockResolvedValue(undefined);
  });

  describe('preview', () => {
    it('lists what is still open and rolls back without committing', async () => {
      const db = scriptedDb(rules([['DELETE FROM printers', [{}]]]));
      const service = new PlatformPrinterEraseService(db as any);

      const preview = await service.preview('pi-01');

      expect(preview.pending.map((p) => p.key)).toEqual([
        'pending_refunds',
        'open_prints',
        'printers_online',
      ]);
      expect(preview.pending.find((p) => p.key === 'pending_refunds')?.count).toBe(2);
      expect(db.client.query).toHaveBeenCalledWith('ROLLBACK');
      expect(db.client.query).not.toHaveBeenCalledWith('COMMIT');
    });

    it('404s for an unknown printer without opening a transaction', async () => {
      const db = scriptedDb([]);
      const service = new PlatformPrinterEraseService(db as any);

      await expect(service.preview('pi-missing')).rejects.toMatchObject({ statusCode: 404 });
      expect(db.getClient).not.toHaveBeenCalled();
    });
  });

  describe('erase', () => {
    it('refuses an ID that does not match, before checking the code', async () => {
      const db = scriptedDb(rules());
      const service = new PlatformPrinterEraseService(db as any);
      const stepUp = jest.spyOn(adminAuthService, 'verifyStepUpCode');

      await expect(
        service.erase({
          printerId: 'pi-01',
          confirmPrinterId: 'pi-02',
          code: '123456',
          adminId: ADMIN_ID,
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'CONFIRMATION_MISMATCH' });

      expect(stepUp).not.toHaveBeenCalled();
      expect(db.getClient).not.toHaveBeenCalled();
    });

    it('does not erase when the authenticator code is refused', async () => {
      const db = scriptedDb(rules());
      const service = new PlatformPrinterEraseService(db as any);
      jest
        .spyOn(adminAuthService, 'verifyStepUpCode')
        .mockRejectedValue(
          Object.assign(new Error('Verification code is incorrect'), { statusCode: 403 })
        );

      await expect(
        service.erase({
          printerId: 'pi-01',
          confirmPrinterId: 'pi-01',
          code: '000000',
          adminId: ADMIN_ID,
        })
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(db.getClient).not.toHaveBeenCalled();
    });

    it('erases in one transaction: audit guard lifted and restored, printer removed, then committed', async () => {
      const db = scriptedDb(rules([['DELETE FROM printers', [{}]]]));
      const service = new PlatformPrinterEraseService(db as any);
      jest.spyOn(adminAuthService, 'verifyStepUpCode').mockResolvedValue(undefined);

      const result = await service.erase({
        printerId: 'pi-01',
        confirmPrinterId: 'pi-01',
        code: '123456',
        adminId: ADMIN_ID,
      });

      const sql = db.calls.map((c) => c.sql);
      const disable = sql.findIndex((s) =>
        s.includes('DISABLE TRIGGER trg_audit_logs_append_only')
      );
      const enable = sql.findIndex((s) => s.includes('ENABLE TRIGGER trg_audit_logs_append_only'));
      const commit = sql.indexOf('COMMIT');
      expect(disable).toBeGreaterThan(-1);
      expect(enable).toBeGreaterThan(disable);
      expect(commit).toBeGreaterThan(enable);
      expect(db.client.query).not.toHaveBeenCalledWith('ROLLBACK');
      expect(db.sqlFor('DELETE FROM printers')).toHaveLength(1);
      expect(db.sqlFor('DELETE FROM print_jobs')).toHaveLength(1);
      expect(auditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'platform.printer_erased', organizationId: ORG_ID }),
        db.client
      );
      expect(result.printerId).toBe('pi-01');
    });

    it('rolls everything back when a step fails', async () => {
      const db = scriptedDb(rules());
      const original = db.client.query.getMockImplementation()!;
      db.client.query.mockImplementation(async (sql: any, params: any) => {
        if (String(sql).startsWith('DELETE FROM printers')) {
          throw new Error('foreign key violation');
        }
        return original(sql, params);
      });
      const service = new PlatformPrinterEraseService(db as any);
      jest.spyOn(adminAuthService, 'verifyStepUpCode').mockResolvedValue(undefined);

      await expect(
        service.erase({
          printerId: 'pi-01',
          confirmPrinterId: 'pi-01',
          code: '123456',
          adminId: ADMIN_ID,
        })
      ).rejects.toThrow('foreign key violation');

      expect(db.client.query).toHaveBeenCalledWith('ROLLBACK');
      expect(db.client.query).not.toHaveBeenCalledWith('COMMIT');
      expect(auditService.record).not.toHaveBeenCalled();
      expect(storageService.deleteFile).not.toHaveBeenCalled();
    });
  });
});
