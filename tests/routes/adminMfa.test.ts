import bcrypt from 'bcrypt';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../../src/app';
import env from '../../src/config/environment';
import { adminToken, useScriptedDb } from '../helpers/http';
import { counterAt, encryptWithKey, totpForCounter } from '../../src/utils/totp';

jest.mock('../../src/config/database');

const API = '/api/v1/admin';
const KEY = crypto.randomBytes(32).toString('base64');
const SECRET = crypto.randomBytes(20);
const PASSWORD = 'Correct-horse-1';

const currentCode = () => totpForCounter(SECRET, counterAt(Date.now()));
const mfaToken = () =>
  jwt.sign({ sub: 'admin-1', typ: 'admin_mfa' }, env.jwt.secret, { expiresIn: '5m' });

const loginRow = async (mfaEnabled: boolean) => ({
  id: 'admin-1',
  email: 'owner@example.test',
  password_hash: await bcrypt.hash(PASSWORD, 4),
  full_name: null,
  role: 'super_admin',
  organization_id: null,
  is_active: true,
  must_change_password: false,
  failed_login_attempts: 0,
  locked_until: null,
  deleted_at: null,
  org_status: null,
  mfa_enabled: mfaEnabled,
  is_locked: false,
});

const challengeRow = (lastCounter: string | null = null) => ({
  id: 'admin-1',
  email: 'owner@example.test',
  password_hash: 'unused',
  full_name: null,
  role: 'super_admin',
  organization_id: null,
  is_active: true,
  must_change_password: false,
  failed_login_attempts: 0,
  locked_until: null,
  deleted_at: null,
  org_status: null,
  mfa_secret_enc: encryptWithKey(SECRET, KEY),
  mfa_last_counter: lastCounter,
  mfa_failed_attempts: 0,
  mfa_recovery_hashes: [],
  mfa_enabled: true,
  is_locked: false,
});

beforeAll(() => {
  // env is read once at load; the test key is set on the live object.
  (env.security as { mfa_encryption_key: string | null }).mfa_encryption_key = KEY;
});

describe('super admin sign-in with TOTP (SA-01)', () => {
  it('password alone returns a challenge and no tokens for an enrolled super admin', async () => {
    useScriptedDb([['lower(au.email)', [await loginRow(true)]]]);
    const res = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: 'owner@example.test', password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.data.mfaRequired).toBe(true);
    expect(res.body.data.mfaToken).toEqual(expect.any(String));
    expect(res.body.data.accessToken).toBeUndefined();
    expect(res.body.data.refreshToken).toBeUndefined();
  });

  it('a correct TOTP code completes sign-in', async () => {
    useScriptedDb([
      ['au.mfa_secret_enc, au.mfa_last_counter', [challengeRow()]],
      ['SET mfa_last_counter = $2::bigint', [{ id: 'admin-1' }]],
    ]);
    const res = await request(app)
      .post(`${API}/auth/mfa/verify`)
      .send({ mfaToken: mfaToken(), code: currentCode() });

    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toEqual(expect.any(String));
    expect(res.body.data.refreshToken).toEqual(expect.any(String));
  });

  it('a code that was already accepted is refused as a replay', async () => {
    useScriptedDb([
      ['au.mfa_secret_enc, au.mfa_last_counter', [challengeRow(String(counterAt(Date.now())))]],
      // The counter did not move forward, so the claim matches nothing.
      ['SET mfa_last_counter = $2::bigint', []],
    ]);
    const res = await request(app)
      .post(`${API}/auth/mfa/verify`)
      .send({ mfaToken: mfaToken(), code: currentCode() });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_MFA_CODE');
  });

  it('a wrong code is refused', async () => {
    useScriptedDb([['au.mfa_secret_enc, au.mfa_last_counter', [challengeRow()]]]);
    const wrong = currentCode() === '000000' ? '111111' : '000000';
    const res = await request(app)
      .post(`${API}/auth/mfa/verify`)
      .send({ mfaToken: mfaToken(), code: wrong });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_MFA_CODE');
  });

  it('an access token cannot be used as the sign-in challenge', async () => {
    const res = await request(app)
      .post(`${API}/auth/mfa/verify`)
      .send({ mfaToken: adminToken(), code: currentCode() });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('MFA_CHALLENGE_EXPIRED');
  });
});

describe('super admin MFA enrolment and gate', () => {
  it('an account without MFA gets 403 MFA_SETUP_REQUIRED on platform routes', async () => {
    useScriptedDb([
      [
        '/* admin_session_gate */',
        [{ role: 'super_admin', mfa_enabled: false, revoked_since_issue: false }],
      ],
    ]);
    const res = await request(app)
      .get(`${API}/permissions`)
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MFA_SETUP_REQUIRED');
  });

  it('the same account can still read its profile, which says setup is required', async () => {
    useScriptedDb([
      [
        '/* admin_session_gate */',
        [{ role: 'super_admin', mfa_enabled: false, revoked_since_issue: false }],
      ],
    ]);
    const res = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data.mfaSetupRequired).toBe(true);
  });

  it('setup returns a secret and an otpauth URI, and stores only the encrypted form', async () => {
    const db = useScriptedDb([
      [
        '/* admin_session_gate */',
        [{ role: 'super_admin', mfa_enabled: false, revoked_since_issue: false }],
      ],
      [
        'SELECT role, email',
        [{ role: 'super_admin', email: 'owner@example.test', mfa_enabled: false }],
      ],
    ]);
    const res = await request(app)
      .post(`${API}/auth/mfa/setup`)
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const write = db.sqlFor('SET mfa_secret_enc');
    expect(write).toHaveLength(1);
    expect(JSON.stringify(write[0].params)).not.toContain(res.body.data.secret);
  });

  it('confirming with a correct code enables MFA and returns eight recovery codes once', async () => {
    useScriptedDb([
      [
        '/* admin_session_gate */',
        [{ role: 'super_admin', mfa_enabled: false, revoked_since_issue: false }],
      ],
      [
        'SELECT mfa_secret_enc',
        [{ mfa_secret_enc: encryptWithKey(SECRET, KEY), mfa_enabled: false }],
      ],
      ['SET mfa_enabled_at = NOW()', [{ id: 'admin-1' }]],
    ]);
    const res = await request(app)
      .post(`${API}/auth/mfa/confirm`)
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ code: currentCode() });

    expect(res.status).toBe(200);
    expect(res.body.data.recoveryCodes).toHaveLength(8);
  });

  it('a wrong code during confirmation enables nothing', async () => {
    const db = useScriptedDb([
      [
        '/* admin_session_gate */',
        [{ role: 'super_admin', mfa_enabled: false, revoked_since_issue: false }],
      ],
      [
        'SELECT mfa_secret_enc',
        [{ mfa_secret_enc: encryptWithKey(SECRET, KEY), mfa_enabled: false }],
      ],
    ]);
    const wrong = currentCode() === '000000' ? '111111' : '000000';
    const res = await request(app)
      .post(`${API}/auth/mfa/confirm`)
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ code: wrong });

    expect(res.status).toBe(400);
    expect(db.sqlFor('SET mfa_enabled_at')).toHaveLength(0);
  });
});

describe('session gate (BE-05)', () => {
  it('a token issued before the account was revoked is refused', async () => {
    useScriptedDb([
      [
        '/* admin_session_gate */',
        [{ role: 'super_admin', mfa_enabled: true, revoked_since_issue: true }],
      ],
    ]);
    const res = await request(app)
      .get(`${API}/permissions`)
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(401);
  });

  it('a token for a deactivated or deleted account is refused', async () => {
    // The gate query filters on is_active and deleted_at, so it returns no row.
    useScriptedDb([['/* admin_session_gate */', []]]);
    const res = await request(app)
      .get(`${API}/permissions`)
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(401);
  });

  it('a token with no issue time is refused', async () => {
    useScriptedDb([]);
    const token = jwt.sign(
      {
        sub: 'admin-1',
        email: 'a@example.test',
        role: 'super_admin',
        org: null,
        perms: [],
        typ: 'admin_access',
      },
      env.jwt.secret,
      { noTimestamp: true, expiresIn: '5m' }
    );
    const res = await request(app)
      .get(`${API}/permissions`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
  });
});
