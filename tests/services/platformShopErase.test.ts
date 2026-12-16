/* eslint-disable @typescript-eslint/no-explicit-any */
import { PlatformShopEraseService } from '../../src/services/platformShopEraseService';
import { AdminAuthService } from '../../src/services/adminAuthService';
import { adminAuthService } from '../../src/services/adminAuthService';
import { auditService } from '../../src/services/auditService';
import { storageService } from '../../src/services/storageService';
import env from '../../src/config/environment';
import { counterAt, encryptWithKey, newTotpSecret, totpForCounter } from '../../src/utils/totp';
import { scriptedDb } from '../helpers/fakeDb';
import { PENDING_LABELS } from '../../src/services/erasePending';

jest.mock('../../src/services/storageService', () => ({
  storageService: { deleteFile: jest.fn().mockResolvedValue(undefined) },
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const SHOP = { id: ORG_ID, slug: 'shop-alpha' };

function eraseRules(extra: Array<[string, any]> = []) {
  return [['FROM organizations WHERE id = $1', [SHOP]], ...extra] as Array<[string, any]>;
}

describe('PlatformShopEraseService', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    (storageService.deleteFile as jest.Mock).mockClear();
    jest.spyOn(auditService, 'record').mockResolvedValue(undefined);
  });

  describe('preview', () => {
    it('reports row counts and rolls back, never committing', async () => {
      const db = scriptedDb(eraseRules([['DELETE FROM kiosks', [{}, {}]]]));
      const service = new PlatformShopEraseService(db as any);

      const preview = await service.preview(ORG_ID);

      expect(preview.rows.kiosks).toBe(2);
      expect(db.client.query).toHaveBeenCalledWith('ROLLBACK');
      expect(db.client.query).not.toHaveBeenCalledWith('COMMIT');
    });

    it('lists still-open items and does not refuse because of them', async () => {
      const db = scriptedDb(
        eraseRules([
          [
            'AS pending_refunds',
            [
              {
                pending_refunds: 3,
                pending_payments: 0,
                open_prints: 0,
                unpaid_billing: 0,
                unpaid_subscription: 0,
                printers_online: 0,
              },
            ],
          ],
        ])
      );
      const service = new PlatformShopEraseService(db as any);

      const preview = await service.preview(ORG_ID);

      expect(preview.pending).toEqual([
        { key: 'pending_refunds', label: PENDING_LABELS.pending_refunds, count: 3 },
      ]);
    });

    it('404s for an unknown shop without opening a transaction', async () => {
      const db = scriptedDb([]);
      const service = new PlatformShopEraseService(db as any);

      await expect(service.preview(ORG_ID)).rejects.toMatchObject({ statusCode: 404 });
      expect(db.getClient).not.toHaveBeenCalled();
    });
  });

  describe('erase: refusals before anything is touched', () => {
    it('refuses a slug that does not match, before checking the code', async () => {
      const db = scriptedDb(eraseRules());
      const service = new PlatformShopEraseService(db as any);
      const stepUp = jest.spyOn(adminAuthService, 'verifyStepUpCode');

      await expect(
        service.erase({
          organizationId: ORG_ID,
          confirmSlug: 'shop-beta',
          code: '123456',
          adminId: ADMIN_ID,
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'CONFIRMATION_MISMATCH' });

      expect(stepUp).not.toHaveBeenCalled();
      expect(db.getClient).not.toHaveBeenCalled();
    });

    it('does not erase when the authenticator code is refused', async () => {
      const db = scriptedDb(eraseRules());
      const service = new PlatformShopEraseService(db as any);
      jest
        .spyOn(adminAuthService, 'verifyStepUpCode')
        .mockRejectedValue(
          Object.assign(new Error('Verification code is incorrect'), { statusCode: 403 })
        );

      await expect(
        service.erase({
          organizationId: ORG_ID,
          confirmSlug: 'shop-alpha',
          code: '000000',
          adminId: ADMIN_ID,
        })
      ).rejects.toThrow('Verification code is incorrect');

      expect(db.getClient).not.toHaveBeenCalled();
      expect(storageService.deleteFile).not.toHaveBeenCalled();
    });
  });

  describe('erase: the transaction', () => {
    it('lifts the guards, erases, restores the guards, audits, and commits', async () => {
      const db = scriptedDb(
        eraseRules([
          ['SELECT s3_key AS key', [{ key: 'docs/one.pdf' }, { key: 'docs/two.pdf' }]],
          ['DELETE FROM kiosks', [{}]],
        ])
      );
      const service = new PlatformShopEraseService(db as any);
      jest.spyOn(adminAuthService, 'verifyStepUpCode').mockResolvedValue(undefined);

      const outcome = await service.erase({
        organizationId: ORG_ID,
        confirmSlug: 'shop-alpha',
        code: '123456',
        adminId: ADMIN_ID,
        ipAddress: '127.0.0.1',
        userAgent: 'jest',
      });

      // The shop lookup runs before BEGIN; the transaction is everything after it.
      const all: string[] = db.client.query.mock.calls.map((c: any[]) => String(c[0]));
      const sql = all.slice(all.indexOf('BEGIN'));
      const has = (fragment: string) => sql.some((s) => s.includes(fragment));

      expect(sql[0]).toBe('BEGIN');
      expect(sql[sql.length - 1]).toBe('COMMIT');
      expect(has('ROLLBACK')).toBe(false);
      expect(has('DISABLE TRIGGER trg_audit_logs_append_only')).toBe(true);
      expect(has('DISABLE TRIGGER trg_partner_contracts_guard')).toBe(true);
      expect(has('DISABLE TRIGGER trg_billing_charges_guard')).toBe(true);
      expect(has('DISABLE TRIGGER trg_partner_documents_guard')).toBe(true);
      expect(has('DISABLE TRIGGER trg_revenue_split_terms_immutable')).toBe(true);
      expect(has('ENABLE TRIGGER trg_audit_logs_append_only')).toBe(true);
      expect(has('ENABLE TRIGGER trg_partner_contracts_guard')).toBe(true);

      // Guards come back on before the commit.
      const enableAt = sql.indexOf(
        'ALTER TABLE partner_documents ENABLE TRIGGER trg_partner_documents_guard'
      );
      expect(enableAt).toBeGreaterThan(-1);
      expect(enableAt).toBeLessThan(sql.indexOf('COMMIT'));

      // The shop is scoped by the session setting, not string-built ids.
      expect(sql.join('\n')).not.toContain(ORG_ID);

      expect(auditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'platform.shop_erased', actorId: ADMIN_ID }),
        expect.anything()
      );

      expect(storageService.deleteFile).toHaveBeenCalledWith('docs/one.pdf');
      expect(storageService.deleteFile).toHaveBeenCalledWith('docs/one.pdf-thumb.jpg');
      expect(outcome.storageObjectsRemoved).toBe(2);
      expect(outcome.storageObjectsFailed).toBe(0);
    });

    it('rolls everything back when any step fails, so nothing is half-erased', async () => {
      const db = scriptedDb(eraseRules());
      const service = new PlatformShopEraseService(db as any);
      jest.spyOn(adminAuthService, 'verifyStepUpCode').mockResolvedValue(undefined);

      const original = db.client.query.getMockImplementation()!;
      db.client.query.mockImplementation(async (sql: any, params?: any) => {
        if (String(sql).startsWith('DELETE FROM payments')) {
          throw new Error('foreign key violation');
        }
        return original(sql, params);
      });

      await expect(
        service.erase({
          organizationId: ORG_ID,
          confirmSlug: 'shop-alpha',
          code: '123456',
          adminId: ADMIN_ID,
        })
      ).rejects.toThrow('foreign key violation');

      const sql: string[] = db.client.query.mock.calls.map((c: any[]) => String(c[0]));
      expect(sql).toContain('ROLLBACK');
      expect(sql).not.toContain('COMMIT');
      expect(auditService.record).not.toHaveBeenCalled();
      expect(storageService.deleteFile).not.toHaveBeenCalled();
    });
  });
});

describe('AdminAuthService.verifyStepUpCode', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');
  const secret = newTotpSecret();

  beforeEach(() => {
    jest.restoreAllMocks();
    (env.security as any).mfa_encryption_key = KEY;
    jest.spyOn(auditService, 'record').mockResolvedValue(undefined);
  });

  const enrolledSuperAdmin = (overrides: Record<string, unknown> = {}) => ({
    id: ADMIN_ID,
    email: 'owner@example.test',
    role: 'super_admin',
    organization_id: null,
    is_active: true,
    must_change_password: false,
    mfa_secret_enc: encryptWithKey(secret, KEY),
    mfa_last_counter: null,
    mfa_failed_attempts: 0,
    mfa_recovery_hashes: [],
    mfa_enabled: true,
    is_locked: false,
    ...overrides,
  });

  it('accepts the current authenticator code and records it as used', async () => {
    const code = totpForCounter(secret, counterAt(Date.now()));
    const db = scriptedDb([
      ['SELECT au.id, au.email', [enrolledSuperAdmin()]],
      ['SET mfa_last_counter', [{ id: ADMIN_ID }]],
    ]);
    const service = new AdminAuthService(db as any);

    await expect(
      service.verifyStepUpCode({ adminId: ADMIN_ID, code, purpose: 'shop_erase' })
    ).resolves.toBeUndefined();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SET mfa_last_counter'),
      expect.anything()
    );
  });

  it('refuses a code already used (replay) with 403, not 401', async () => {
    const code = totpForCounter(secret, counterAt(Date.now()));
    const db = scriptedDb([
      ['SELECT au.id, au.email', [enrolledSuperAdmin({ mfa_last_counter: counterAt(Date.now()) })]],
      ['SET mfa_last_counter', []],
      ['SET mfa_failed_attempts = $2', []],
    ]);
    const service = new AdminAuthService(db as any);

    await expect(
      service.verifyStepUpCode({ adminId: ADMIN_ID, code, purpose: 'shop_erase' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'INVALID_MFA_CODE' });
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SET mfa_failed_attempts'),
      expect.anything()
    );
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin.mfa_failed',
        details: expect.objectContaining({ purpose: 'shop_erase' }),
      })
    );
  });

  it('refuses a wrong code with 403 and counts the failure', async () => {
    const db = scriptedDb([
      ['SELECT au.id, au.email', [enrolledSuperAdmin()]],
      ['SET mfa_failed_attempts = $2', []],
    ]);
    const service = new AdminAuthService(db as any);

    await expect(
      service.verifyStepUpCode({ adminId: ADMIN_ID, code: '000000', purpose: 'shop_erase' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'INVALID_MFA_CODE' });
  });

  it('refuses a locked account with 423', async () => {
    const db = scriptedDb([['SELECT au.id, au.email', [enrolledSuperAdmin({ is_locked: true })]]]);
    const service = new AdminAuthService(db as any);

    await expect(
      service.verifyStepUpCode({ adminId: ADMIN_ID, code: '123456', purpose: 'shop_erase' })
    ).rejects.toMatchObject({ statusCode: 423 });
  });

  it('refuses an account that is not an enrolled super admin', async () => {
    const db = scriptedDb([
      ['SELECT au.id, au.email', [enrolledSuperAdmin({ role: 'owner', mfa_enabled: false })]],
    ]);
    const service = new AdminAuthService(db as any);

    await expect(
      service.verifyStepUpCode({ adminId: ADMIN_ID, code: '123456', purpose: 'shop_erase' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'MFA_SETUP_REQUIRED' });
  });
});
