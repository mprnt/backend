import crypto from 'crypto';
import { AppError } from './errors';

/**
 * RFC 6238 time-based one-time passwords (HMAC-SHA1, 6 digits, 30-second step),
 * the scheme every common authenticator app uses. Implemented here so no extra
 * dependency sits on the login path.
 */

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Accept one step either side to absorb clock drift between phone and server. */
export const TOTP_WINDOW = 1;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The TOTP counter (time step index) for a given instant. */
export function counterAt(nowMs: number): number {
  return Math.floor(nowMs / 1000 / STEP_SECONDS);
}

export function totpForCounter(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  // The counter is far below 2^53, so the high word is zero.
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', secret).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * Returns the counter that matched, or null. The caller must reject any counter
 * not greater than the last one it accepted, which stops replay within the window.
 */
export function matchTotp(secret: Buffer, code: string, nowMs: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = counterAt(nowMs);
  for (let c = current - TOTP_WINDOW; c <= current + TOTP_WINDOW; c++) {
    const expected = Buffer.from(totpForCounter(secret, c));
    const given = Buffer.from(code);
    if (crypto.timingSafeEqual(expected, given)) return c;
  }
  return null;
}

export function newTotpSecret(): Buffer {
  return crypto.randomBytes(20);
}

export function otpauthUri(secret: Buffer, accountLabel: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${accountLabel}`);
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Encrypts a value with AES-256-GCM. Key is 32 bytes, base64. */
export function encryptWithKey(plain: Buffer, keyB64: string | null): string {
  const key = mfaKeyBytes(keyB64);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

export function decryptWithKey(payload: string, keyB64: string | null): Buffer {
  const key = mfaKeyBytes(keyB64);
  const [version, ivB64, tagB64, dataB64] = payload.split(':');
  if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) {
    throw new AppError('Stored MFA secret is malformed', 500, 'MFA_SECRET_INVALID');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
}

function mfaKeyBytes(keyB64: string | null): Buffer {
  if (!keyB64) {
    throw new AppError(
      'MFA cannot be set up until MFA_ENCRYPTION_KEY is set on the server',
      503,
      'MFA_KEY_MISSING'
    );
  }
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) {
    throw new AppError(
      'MFA_ENCRYPTION_KEY must be 32 random bytes, base64 encoded',
      500,
      'MFA_KEY_INVALID'
    );
  }
  return key;
}

/** Eight single-use recovery codes, shown once. Returned plain; only hashes are stored. */
export function newRecoveryCodes(count = 8): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: count }, () => {
    const bytes = crypto.randomBytes(10);
    let raw = '';
    for (const b of bytes) raw += alphabet[b % alphabet.length];
    return `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
  });
}

/** Normalises what a person typed (case, spaces, dashes) before hashing. */
export function hashRecoveryCode(code: string): string {
  const normalised = code.toLowerCase().replace(/[\s-]/g, '');
  return crypto.createHash('sha256').update(normalised, 'utf8').digest('hex');
}
