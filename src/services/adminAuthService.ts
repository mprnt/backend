import crypto from 'crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { Database, db } from '../config/database';
import env from '../config/environment';
import { AppError } from '../utils/errors';
import {
  AdminPrincipal,
  AdminRole,
  AdminTokenPair,
  Permission,
  resolvePermissions,
} from '../types/admin';
import logger from '../utils/logger';
import {
  base32Encode,
  decryptWithKey,
  encryptWithKey,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
} from '../utils/totp';
import { auditService } from './auditService';

interface AdminRow {
  id: string;
  email: string;
  password_hash: string;
  full_name: string | null;
  role: AdminRole;
  organization_id: string | null;
  is_active: boolean;
  must_change_password: boolean;
  failed_login_attempts: number;
  locked_until: Date | null;
  deleted_at: Date | null;
  org_status: OrganizationStatus | null;
  /** Super admins: whether a TOTP app is enrolled. */
  mfa_enabled?: boolean;
}

/** Outcome of the password step: either tokens, or a request for the TOTP code. */
export type LoginResult =
  | { kind: 'mfa_required'; mfaToken: string }
  | {
      kind: 'signed_in';
      tokens: AdminTokenPair;
      principal: AdminPrincipal;
      mustChangePassword: boolean;
    };

const MFA_CHALLENGE_TTL = '5m';
const MFA_ISSUER = 'MPRNT Platform';

interface AdminLoginRow extends AdminRow {
  is_locked: boolean;
}

type OrganizationStatus = 'active' | 'suspended';

interface RefreshedAdminRow extends AdminRow {
  token_id: string;
  admin_user_id: string;
  revoked_at: Date | null;
  is_expired: boolean;
}

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

export interface AccessTokenClaims {
  sub: string;
  email: string;
  role: AdminRole;
  org: string | null;
  perms: Permission[];
  typ: 'admin_access';
  /** must_change_password at issue time; refresh re-reads it from the database. */
  mcp?: boolean;
  /** Set by jsonwebtoken at signing; compared with the account's session cutoff. */
  iat?: number;
}

export class AdminAuthService {
  constructor(private database: Database = db) {}

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  }

  /**
   * Authenticate an admin by email and password.
   *
   * Timing and messaging are deliberately uniform: an unknown email, a wrong
   * password and a soft-deleted account all produce the same error, so the
   * endpoint cannot be used to discover which addresses have accounts.
   */
  async login(params: {
    email: string;
    password: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<LoginResult> {
    const result = await this.database.query<AdminLoginRow>(
      // The lock check is evaluated by Postgres. These columns are
      // `timestamp without time zone`, so reading one into JS interprets it in
      // the process's local zone — on a non-UTC host a future lock reads as
      // past and the lockout silently stops working.
      `SELECT au.id, au.email, au.password_hash, au.full_name, au.role, au.organization_id,
              au.is_active, au.must_change_password, au.failed_login_attempts,
              au.locked_until, au.deleted_at, o.status AS org_status,
              (au.mfa_enabled_at IS NOT NULL) AS mfa_enabled,
              (au.locked_until IS NOT NULL AND au.locked_until > NOW()) AS is_locked
         FROM admin_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
        WHERE lower(au.email) = lower($1) AND au.deleted_at IS NULL`,
      [params.email]
    );

    const invalid = new AppError('Invalid email or password', 401);

    if (result.rows.length === 0) {
      // Spend comparable time to a real verification so absence is not detectable
      // from response latency alone.
      await bcrypt.compare(params.password, '$2b$12$' + 'x'.repeat(53));
      await this.auditFailure(null, 'unknown_account', params);
      throw invalid;
    }

    const row = result.rows[0];

    if ((row as AdminRow & { is_locked: boolean }).is_locked) {
      // Same answer as a wrong password, so a 423 cannot be used to learn which
      // addresses are accounts (BE-04). The lock itself still holds and is audited.
      await this.auditFailure(row, 'account_locked', params);
      throw invalid;
    }

    const passwordOk = await bcrypt.compare(params.password, row.password_hash);

    if (!passwordOk) {
      const lockedNow = await this.registerFailedAttempt(row.id, row.failed_login_attempts);
      await this.auditFailure(row, 'bad_password', params);
      if (lockedNow) {
        await auditService.record({
          actorId: row.id,
          actorScope: row.role === 'super_admin' ? 'platform' : 'shop',
          organizationId: row.organization_id,
          action: 'admin.account_locked',
          details: { lockMinutes: LOCKOUT_MINUTES },
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        });
      }
      throw invalid;
    }

    if (!row.is_active) {
      throw new AppError('This account has been deactivated', 403);
    }

    // A suspended shop cannot be signed into at all — including by its owner.
    if (row.role !== 'super_admin' && row.org_status === 'suspended') {
      throw new AppError('This organization is suspended. Contact support.', 403);
    }

    // An enrolled super admin must also present a TOTP code. No tokens are issued
    // until that second step passes (see completeMfaSignIn).
    if (row.role === 'super_admin' && row.mfa_enabled) {
      return { kind: 'mfa_required', mfaToken: this.issueMfaChallenge(row.id) };
    }

    await this.database.query(
      `UPDATE admin_users
          SET failed_login_attempts = 0, locked_until = NULL,
              last_login_at = NOW(), last_login_ip = $2, updated_at = NOW()
        WHERE id = $1`,
      [row.id, params.ipAddress ?? null]
    );

    const principal = await this.toPrincipal(row);
    const tokens = await this.issueTokens(principal, params.ipAddress, params.userAgent);

    logger.info('Admin signed in', { adminId: row.id, role: row.role, org: row.organization_id });

    return {
      kind: 'signed_in',
      tokens,
      principal,
      mustChangePassword: row.must_change_password,
    };
  }

  /**
   * Record a failed sign-in. Until now these left no trace, so repeated guessing
   * against an account was invisible until it happened to trip the lock.
   *
   * An attempt against an unknown address is platform-scoped: it belongs to no
   * shop, and the attempted address may be anyone's. An attempt against a real
   * shop account is visible to that shop, so an owner can see someone guessing
   * at their staff's passwords. The password itself is never recorded.
   */
  private async auditFailure(
    row: AdminRow | null,
    reason: 'unknown_account' | 'bad_password' | 'account_locked',
    params: { email: string; ipAddress?: string; userAgent?: string }
  ): Promise<void> {
    await auditService.record({
      actorId: row?.id ?? null,
      actorScope: row && row.role !== 'super_admin' ? 'shop' : 'platform',
      organizationId: row?.organization_id ?? null,
      action: 'admin.login_failed',
      details: { reason, ...(row ? {} : { attemptedEmail: params.email.toLowerCase() }) },
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });
  }

  /** @returns true when this attempt is the one that locked the account. */
  private async registerFailedAttempt(adminId: string, current: number): Promise<boolean> {
    const attempts = (current || 0) + 1;
    const lock = attempts >= MAX_FAILED_ATTEMPTS;

    await this.database.query(
      `UPDATE admin_users
          SET failed_login_attempts = $2,
              locked_until = CASE WHEN $3 THEN NOW() + ($4 || ' minutes')::interval ELSE locked_until END,
              updated_at = NOW()
        WHERE id = $1`,
      [adminId, attempts, lock, String(LOCKOUT_MINUTES)]
    );

    if (lock) {
      logger.warn('Admin account locked after repeated failures', { adminId, attempts });
    }

    return lock;
  }

  private async toPrincipal(row: AdminRow): Promise<AdminPrincipal> {
    const overrides = await this.database.query<{ permission: string; effect: 'grant' | 'deny' }>(
      `SELECT permission, effect FROM admin_permission_overrides WHERE admin_user_id = $1`,
      [row.id]
    );

    return {
      id: row.id,
      email: row.email,
      role: row.role,
      organizationId: row.organization_id,
      permissions: resolvePermissions(row.role, overrides.rows),
      isSuperAdmin: row.role === 'super_admin',
      mustChangePassword: row.must_change_password === true,
      mfaSetupRequired: row.role === 'super_admin' && row.mfa_enabled !== true,
    };
  }

  private async issueTokens(
    principal: AdminPrincipal,
    ipAddress?: string,
    userAgent?: string
  ): Promise<AdminTokenPair> {
    const claims: AccessTokenClaims = {
      sub: principal.id,
      email: principal.email,
      role: principal.role,
      org: principal.organizationId,
      perms: principal.permissions,
      typ: 'admin_access',
      mcp: principal.mustChangePassword === true,
    };

    const accessToken = jwt.sign(claims, env.jwt.secret, {
      expiresIn: env.admin.access_token_ttl,
    } as jwt.SignOptions);

    const refreshToken = crypto.randomBytes(48).toString('base64url');

    await this.database.query(
      `INSERT INTO admin_refresh_tokens (
         admin_user_id, token_hash, expires_at, user_agent, ip_address
       ) VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval, $4, $5)`,
      [
        principal.id,
        this.hashToken(refreshToken),
        String(env.admin.refresh_token_ttl_seconds),
        userAgent ?? null,
        ipAddress ?? null,
      ]
    );

    return {
      accessToken,
      refreshToken,
      expiresIn: env.admin.access_token_ttl_seconds,
    };
  }

  /**
   * Exchange a refresh token for a new pair.
   *
   * The presented token is rotated: it is revoked and linked to its replacement,
   * so a token that is ever replayed after use is detectable.
   */
  async refresh(
    refreshToken: string,
    ipAddress?: string,
    userAgent?: string
  ): Promise<AdminTokenPair> {
    const hash = this.hashToken(refreshToken);

    const stored = await this.database.query<RefreshedAdminRow>(
      // au.id is aliased over rt.id deliberately: the row is fed to
      // toPrincipal(), which reads `id` and must see the admin, not the token.
      // Expiry is compared by Postgres for the same timezone reason as above.
      `SELECT rt.id AS token_id, rt.admin_user_id, rt.revoked_at,
              (rt.expires_at < NOW()) AS is_expired,
              au.id, au.email, au.password_hash, au.full_name, au.role,
              au.organization_id, au.is_active, au.must_change_password,
              au.failed_login_attempts, au.locked_until, au.deleted_at,
              o.status AS org_status,
              (au.mfa_enabled_at IS NOT NULL) AS mfa_enabled
         FROM admin_refresh_tokens rt
         JOIN admin_users au ON au.id = rt.admin_user_id
         LEFT JOIN organizations o ON o.id = au.organization_id
        WHERE rt.token_hash = $1`,
      [hash]
    );

    if (stored.rows.length === 0) {
      throw new AppError('Invalid refresh token', 401);
    }

    const row = stored.rows[0];

    if (row.revoked_at) {
      // A revoked token being presented again means it leaked. Cut every session
      // for that account rather than just refusing this one request.
      logger.warn('Replayed refresh token — revoking all sessions', {
        adminId: row.admin_user_id,
      });
      await this.revokeAllForUser(row.admin_user_id);
      throw new AppError('Invalid refresh token', 401);
    }

    if (row.is_expired) {
      throw new AppError('Refresh token expired', 401);
    }

    if (row.deleted_at || !row.is_active) {
      throw new AppError('Account is no longer active', 403);
    }

    if (row.role !== 'super_admin' && row.org_status === 'suspended') {
      throw new AppError('This organization is suspended', 403);
    }

    // Claim the presented token atomically (BE-06). Two concurrent refreshes with
    // the same token both pass the revoked_at check above; only one may win this
    // conditional update. The loser is treated as a replay.
    const claimed = await this.database.query<{ id: string }>(
      `UPDATE admin_refresh_tokens SET revoked_at = NOW()
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [row.token_id]
    );
    if (claimed.rows.length === 0) {
      logger.warn('Concurrent refresh token reuse — revoking all sessions', {
        adminId: row.admin_user_id,
      });
      await this.revokeAllForUser(row.admin_user_id);
      throw new AppError('Invalid refresh token', 401);
    }

    const principal = await this.toPrincipal(row);
    const tokens = await this.issueTokens(principal, ipAddress, userAgent);

    await this.database.query(
      `UPDATE admin_refresh_tokens
          SET replaced_by = (SELECT id FROM admin_refresh_tokens
                              WHERE token_hash = $2 ORDER BY created_at DESC LIMIT 1)
        WHERE id = $1`,
      [row.token_id, this.hashToken(tokens.refreshToken)]
    );

    return tokens;
  }

  async logout(refreshToken: string): Promise<void> {
    await this.database.query(
      `UPDATE admin_refresh_tokens SET revoked_at = NOW()
        WHERE token_hash = $1 AND revoked_at IS NULL`,
      [this.hashToken(refreshToken)]
    );
  }

  /**
   * Revoke every live session for an admin. Called when an account is
   * deactivated, deleted, has its password changed, or replays a refresh token.
   */
  async revokeAllForUser(adminUserId: string): Promise<number> {
    const result = await this.database.query(
      `UPDATE admin_refresh_tokens SET revoked_at = NOW()
        WHERE admin_user_id = $1 AND revoked_at IS NULL`,
      [adminUserId]
    );
    // Access tokens already issued stay signed, so the account also gets a cutoff:
    // loadSessionState refuses any token issued before this instant (BE-05).
    await this.database.query(`UPDATE admin_users SET auth_valid_after = NOW() WHERE id = $1`, [
      adminUserId,
    ]);
    return result.rowCount || 0;
  }

  /**
   * Verify an access token and rebuild the principal from its claims.
   *
   * Permissions are read from the token rather than the database so the hot path
   * stays a single signature check. The cost is that a permission change takes
   * effect on the next refresh, at most `access_token_ttl` later; revoking the
   * refresh token closes that window immediately when it matters.
   */
  verifyAccessToken(token: string): AdminPrincipal {
    let claims: AccessTokenClaims;

    try {
      claims = jwt.verify(token, env.jwt.secret) as AccessTokenClaims;
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        throw new AppError('Session expired', 401);
      }
      throw new AppError('Invalid token', 401);
    }

    if (claims.typ !== 'admin_access') {
      throw new AppError('Invalid token', 401);
    }

    return {
      id: claims.sub,
      email: claims.email,
      role: claims.role,
      organizationId: claims.org,
      permissions: claims.perms || [],
      isSuperAdmin: claims.role === 'super_admin',
      mustChangePassword: claims.mcp === true,
      issuedAt: typeof claims.iat === 'number' ? claims.iat : undefined,
    };
  }

  /**
   * Per-request session gate (BE-05). Runs after the signature check on every
   * authenticated request and reads the account's current state, so revocation
   * takes effect immediately rather than at token expiry.
   *
   * @returns null when the token must be refused.
   */
  async loadSessionState(
    adminId: string,
    issuedAt: number
  ): Promise<{ mfaSetupRequired: boolean } | null> {
    const result = await this.database.query<{
      role: AdminRole;
      mfa_enabled: boolean;
      revoked_since_issue: boolean;
    }>(
      `/* admin_session_gate */
       SELECT au.role,
              (au.mfa_enabled_at IS NOT NULL) AS mfa_enabled,
              (au.auth_valid_after IS NOT NULL
                AND FLOOR(EXTRACT(EPOCH FROM au.auth_valid_after)) > $2) AS revoked_since_issue
         FROM admin_users au
        WHERE au.id = $1 AND au.is_active = true AND au.deleted_at IS NULL`,
      [adminId, issuedAt]
    );

    const row = result.rows[0];
    if (!row || row.revoked_since_issue) return null;

    return { mfaSetupRequired: row.role === 'super_admin' && !row.mfa_enabled };
  }

  // -------------------------------------------------------------------------
  // Two-factor sign-in for super admins (SA-01)
  // -------------------------------------------------------------------------

  /** Proof that the password step passed. Five minutes, and useless on any API route. */
  private issueMfaChallenge(adminId: string): string {
    return jwt.sign({ sub: adminId, typ: 'admin_mfa' }, env.jwt.secret, {
      expiresIn: MFA_CHALLENGE_TTL,
    } as jwt.SignOptions);
  }

  /**
   * Second sign-in step: exchange the challenge and a TOTP code (or a recovery
   * code) for tokens. Codes are single-use: a counter must move forward, and a
   * recovery code is removed in the same statement that accepts it.
   */
  async completeMfaSignIn(params: {
    mfaToken: string;
    code: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{ tokens: AdminTokenPair; principal: AdminPrincipal; mustChangePassword: boolean }> {
    const expired = new AppError(
      'Sign-in step expired. Sign in again.',
      401,
      'MFA_CHALLENGE_EXPIRED'
    );
    const invalid = new AppError('Invalid verification code', 401, 'INVALID_MFA_CODE');

    let subject: string;
    try {
      const claims = jwt.verify(params.mfaToken, env.jwt.secret) as {
        sub?: string;
        typ?: string;
      };
      if (claims.typ !== 'admin_mfa' || !claims.sub) throw expired;
      subject = claims.sub;
    } catch {
      throw expired;
    }

    const result = await this.database.query<
      AdminRow & {
        mfa_secret_enc: string | null;
        mfa_last_counter: string | null;
        mfa_failed_attempts: number;
        mfa_recovery_hashes: string[];
        is_locked: boolean;
      }
    >(
      `SELECT au.id, au.email, au.password_hash, au.full_name, au.role, au.organization_id,
              au.is_active, au.must_change_password, au.failed_login_attempts,
              au.locked_until, au.deleted_at, o.status AS org_status,
              au.mfa_secret_enc, au.mfa_last_counter, au.mfa_failed_attempts,
              au.mfa_recovery_hashes, (au.mfa_enabled_at IS NOT NULL) AS mfa_enabled,
              (au.locked_until IS NOT NULL AND au.locked_until > NOW()) AS is_locked
         FROM admin_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
        WHERE au.id = $1 AND au.deleted_at IS NULL`,
      [subject]
    );

    const row = result.rows[0];
    if (!row || row.role !== 'super_admin' || !row.mfa_enabled) throw expired;
    if (!row.is_active) throw new AppError('This account has been deactivated', 403);
    if (row.is_locked) throw invalid;

    const code = params.code.replace(/\s/g, '');
    const accepted = await this.acceptMfaCode(row, code);

    if (!accepted) {
      await this.registerFailedMfaCode(row, {
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
      throw invalid;
    }

    await this.database.query(
      `UPDATE admin_users
          SET failed_login_attempts = 0, locked_until = NULL,
              last_login_at = NOW(), last_login_ip = $2, updated_at = NOW()
        WHERE id = $1`,
      [row.id, params.ipAddress ?? null]
    );

    const principal = await this.toPrincipal({ ...row, mfa_enabled: true });
    const tokens = await this.issueTokens(principal, params.ipAddress, params.userAgent);

    logger.info('Admin signed in with MFA', { adminId: row.id });

    return { tokens, principal, mustChangePassword: row.must_change_password };
  }

  /**
   * Accepts a TOTP code or a recovery code for an enrolled super admin. A TOTP
   * code is accepted once: its counter must move past the last one accepted. A
   * recovery code is removed in the same statement that accepts it. Shared by
   * sign-in and step-up checks, so both obey the same single-use rules.
   */
  private async acceptMfaCode(
    row: { id: string; mfa_secret_enc: string | null; mfa_recovery_hashes: string[] },
    code: string
  ): Promise<boolean> {
    if (/^\d{6}$/.test(code)) {
      const secret = row.mfa_secret_enc
        ? decryptWithKey(row.mfa_secret_enc, env.security.mfa_encryption_key)
        : null;
      const counter = secret ? matchTotp(secret, code, Date.now()) : null;
      if (counter === null) return false;

      // Only a counter ahead of the last one accepted may pass: a valid code
      // cannot be replayed inside its window.
      const claimed = await this.database.query<{ id: string }>(
        `UPDATE admin_users
            SET mfa_last_counter = $2::bigint, mfa_failed_attempts = 0
          WHERE id = $1 AND (mfa_last_counter IS NULL OR mfa_last_counter < $2::bigint)
          RETURNING id`,
        [row.id, counter]
      );
      return claimed.rows.length > 0;
    }

    const used = await this.database.query<{ id: string }>(
      `UPDATE admin_users
          SET mfa_recovery_hashes = array_remove(mfa_recovery_hashes, $2::text),
              mfa_failed_attempts = 0
        WHERE id = $1 AND $2::text = ANY(mfa_recovery_hashes)
        RETURNING id`,
      [row.id, hashRecoveryCode(code)]
    );
    return used.rows.length > 0;
  }

  /** Counts a wrong code, locks the account after too many, and audits the attempt. */
  private async registerFailedMfaCode(
    row: { id: string; mfa_failed_attempts: number },
    params: { ipAddress?: string; userAgent?: string; purpose?: string }
  ): Promise<void> {
    const attempts = (row.mfa_failed_attempts || 0) + 1;
    const lock = attempts >= MAX_FAILED_ATTEMPTS;
    await this.database.query(
      `UPDATE admin_users
          SET mfa_failed_attempts = $2,
              locked_until = CASE WHEN $3::boolean THEN NOW() + ($4 || ' minutes')::interval ELSE locked_until END,
              updated_at = NOW()
        WHERE id = $1`,
      [row.id, attempts, lock, String(LOCKOUT_MINUTES)]
    );
    await auditService.record({
      actorId: row.id,
      actorScope: 'platform',
      organizationId: null,
      action: 'admin.mfa_failed',
      details: { attempts, locked: lock, ...(params.purpose ? { purpose: params.purpose } : {}) },
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });
  }

  /**
   * Step-up: a signed-in super admin re-enters a current authenticator code (or a
   * recovery code) before a destructive action. It is the same single-use code
   * that signs them in, checked against the same counter, so a code used here
   * cannot be replayed at sign-in or here again. Issues no tokens.
   *
   * Failure answers 403, not 401, so a client never reads a wrong code as an
   * expired session and signs the user out.
   */
  async verifyStepUpCode(params: {
    adminId: string;
    code: string;
    purpose: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<void> {
    const result = await this.database.query<
      AdminRow & {
        mfa_secret_enc: string | null;
        mfa_last_counter: string | null;
        mfa_failed_attempts: number;
        mfa_recovery_hashes: string[];
        is_locked: boolean;
      }
    >(
      `SELECT au.id, au.email, au.password_hash, au.full_name, au.role, au.organization_id,
              au.is_active, au.must_change_password, au.failed_login_attempts,
              au.locked_until, au.deleted_at, o.status AS org_status,
              au.mfa_secret_enc, au.mfa_last_counter, au.mfa_failed_attempts,
              au.mfa_recovery_hashes, (au.mfa_enabled_at IS NOT NULL) AS mfa_enabled,
              (au.locked_until IS NOT NULL AND au.locked_until > NOW()) AS is_locked
         FROM admin_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
        WHERE au.id = $1 AND au.deleted_at IS NULL`,
      [params.adminId]
    );

    const row = result.rows[0];
    if (!row || row.role !== 'super_admin' || !row.mfa_enabled) {
      throw new AppError('Two-factor sign-in is not enabled', 403, 'MFA_SETUP_REQUIRED');
    }
    if (!row.is_active) throw new AppError('This account has been deactivated', 403);
    if (row.is_locked) {
      throw new AppError('Too many failed codes. Try again later.', 423, 'ACCOUNT_LOCKED');
    }

    const code = params.code.replace(/\s/g, '');
    if (await this.acceptMfaCode(row, code)) return;

    await this.registerFailedMfaCode(row, {
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      purpose: params.purpose,
    });
    throw new AppError('Verification code is incorrect', 403, 'INVALID_MFA_CODE');
  }

  /**
   * Start enrolment: generate a secret, store it encrypted, and return it once for
   * the authenticator app. Enrolment is not active until confirmMfaSetup passes.
   */
  async beginMfaSetup(adminId: string): Promise<{ secret: string; otpauthUri: string }> {
    const result = await this.database.query<{
      role: AdminRole;
      email: string;
      mfa_enabled: boolean;
    }>(
      `SELECT role, email, (mfa_enabled_at IS NOT NULL) AS mfa_enabled
         FROM admin_users WHERE id = $1 AND deleted_at IS NULL AND is_active = true`,
      [adminId]
    );
    const row = result.rows[0];
    if (!row) throw new AppError('Account not found', 404);
    if (row.role !== 'super_admin') {
      throw new AppError('Two-factor sign-in applies to platform accounts only', 403);
    }
    if (row.mfa_enabled) {
      throw new AppError('Two-factor sign-in is already enabled', 409, 'MFA_ALREADY_ENABLED');
    }

    const secret = newTotpSecret();
    // Encrypt before writing: with no key configured this throws and stores nothing.
    const encrypted = encryptWithKey(secret, env.security.mfa_encryption_key);

    await this.database.query(
      `UPDATE admin_users
          SET mfa_secret_enc = $2, mfa_last_counter = NULL, updated_at = NOW()
        WHERE id = $1 AND mfa_enabled_at IS NULL`,
      [adminId, encrypted]
    );

    return {
      secret: base32Encode(secret),
      otpauthUri: otpauthUri(secret, row.email, MFA_ISSUER),
    };
  }

  /**
   * Finish enrolment: the first correct code proves the app is set up. Returns the
   * recovery codes exactly once; only their hashes are kept.
   */
  async confirmMfaSetup(adminId: string, code: string): Promise<string[]> {
    const result = await this.database.query<{
      mfa_secret_enc: string | null;
      mfa_enabled: boolean;
    }>(
      `SELECT mfa_secret_enc, (mfa_enabled_at IS NOT NULL) AS mfa_enabled
         FROM admin_users WHERE id = $1 AND deleted_at IS NULL`,
      [adminId]
    );
    const row = result.rows[0];
    if (!row) throw new AppError('Account not found', 404);
    if (row.mfa_enabled) {
      throw new AppError('Two-factor sign-in is already enabled', 409, 'MFA_ALREADY_ENABLED');
    }
    if (!row.mfa_secret_enc) {
      throw new AppError('Start two-factor set-up first', 400, 'MFA_SETUP_NOT_STARTED');
    }

    const secret = decryptWithKey(row.mfa_secret_enc, env.security.mfa_encryption_key);
    const counter = matchTotp(secret, code.replace(/\s/g, ''), Date.now());
    if (counter === null) {
      throw new AppError('Verification code is incorrect', 400, 'INVALID_MFA_CODE');
    }

    const codes = newRecoveryCodes(8);

    // Guarded on the exact secret read above, so a concurrent restart of set-up
    // cannot enable a secret the user never confirmed.
    const enabled = await this.database.query<{ id: string }>(
      `UPDATE admin_users
          SET mfa_enabled_at = NOW(), mfa_recovery_hashes = $2::text[],
              mfa_last_counter = $3::bigint, mfa_failed_attempts = 0, updated_at = NOW()
        WHERE id = $1 AND mfa_enabled_at IS NULL AND mfa_secret_enc = $4
        RETURNING id`,
      [adminId, codes.map(hashRecoveryCode), counter, row.mfa_secret_enc]
    );
    if (enabled.rows.length === 0) {
      throw new AppError('Set-up changed. Start again.', 409, 'MFA_SETUP_CHANGED');
    }

    logger.info('Admin MFA enabled', { adminId });
    return codes;
  }

  async changePassword(
    adminUserId: string,
    currentPassword: string,
    newPassword: string
  ): Promise<void> {
    const result = await this.database.query<Pick<AdminRow, 'password_hash'>>(
      `SELECT password_hash FROM admin_users WHERE id = $1 AND deleted_at IS NULL`,
      [adminUserId]
    );

    if (result.rows.length === 0) {
      throw new AppError('Account not found', 404);
    }

    const ok = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
    if (!ok) {
      // 400, not 401: a 401 here reads as an expired session to the admin proxy.
      throw new AppError('Current password is incorrect', 400, 'INVALID_CURRENT_PASSWORD');
    }

    const hash = await bcrypt.hash(newPassword, env.security.bcrypt_rounds);

    await this.database.query(
      `UPDATE admin_users
          SET password_hash = $2, must_change_password = false,
              password_changed_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [adminUserId, hash]
    );

    // Every other session for this account is now stale.
    await this.revokeAllForUser(adminUserId);

    logger.info('Admin password changed', { adminId: adminUserId });
  }

  /** Housekeeping: drop refresh tokens that expired or were revoked long ago. */
  async pruneExpiredTokens(): Promise<number> {
    const result = await this.database.query(
      `DELETE FROM admin_refresh_tokens
        WHERE expires_at < NOW() - INTERVAL '30 days'
           OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '30 days')`
    );
    return result.rowCount || 0;
  }
}

export const adminAuthService = new AdminAuthService();
