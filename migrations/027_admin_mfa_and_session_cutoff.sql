-- 027: admin session cutoff (BE-05) and TOTP MFA for super admins (SA-01).
--
-- auth_valid_after: access tokens issued before this instant are refused. Set
-- whenever an account's sessions are revoked (password change, reset, role
-- change, deactivation, deletion, permission override, refresh-token replay).
--
-- mfa_*: TOTP secret (AES-256-GCM, key from MFA_ENCRYPTION_KEY), enrolment
-- time, hashed single-use recovery codes, the last accepted TOTP counter (so a
-- code cannot be replayed inside its validity window) and a failure counter.
-- Nothing here changes existing rows' behaviour until an admin enrols.

ALTER TABLE admin_users
  ADD COLUMN IF NOT EXISTS auth_valid_after TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mfa_secret_enc TEXT,
  ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mfa_recovery_hashes TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS mfa_last_counter BIGINT,
  ADD COLUMN IF NOT EXISTS mfa_failed_attempts INTEGER NOT NULL DEFAULT 0;
