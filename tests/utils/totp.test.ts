import crypto from 'crypto';
import {
  base32Decode,
  base32Encode,
  counterAt,
  decryptWithKey,
  encryptWithKey,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  totpForCounter,
} from '../../src/utils/totp';

const KEY = crypto.randomBytes(32).toString('base64');

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 Appendix B, SHA-1, secret "12345678901234567890", 8-digit value
  // 94287082 at T=59. Six digits are the low six of that: 287082.
  const rfcSecret = Buffer.from('12345678901234567890', 'ascii');

  it('matches the RFC 6238 SHA-1 vector at T=59 (six digits)', () => {
    expect(totpForCounter(rfcSecret, counterAt(59_000))).toBe('287082');
  });

  it('accepts the current step and one step either side, and nothing further', () => {
    const now = 1_700_000_000_000;
    const current = counterAt(now);
    const codeFor = (c: number) => totpForCounter(rfcSecret, c);

    expect(matchTotp(rfcSecret, codeFor(current), now)).toBe(current);
    expect(matchTotp(rfcSecret, codeFor(current - 1), now)).toBe(current - 1);
    expect(matchTotp(rfcSecret, codeFor(current + 1), now)).toBe(current + 1);
    expect(matchTotp(rfcSecret, codeFor(current + 2), now)).toBeNull();
    expect(matchTotp(rfcSecret, codeFor(current - 2), now)).toBeNull();
  });

  it('rejects anything that is not six digits', () => {
    expect(matchTotp(rfcSecret, '12345', 59_000)).toBeNull();
    expect(matchTotp(rfcSecret, 'abcdef', 59_000)).toBeNull();
    expect(matchTotp(rfcSecret, '', 59_000)).toBeNull();
  });

  it('round-trips base32 secrets', () => {
    const secret = crypto.randomBytes(20);
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
  });
});

describe('MFA secret encryption', () => {
  it('round-trips with the configured key and never stores plain text', () => {
    const secret = crypto.randomBytes(20);
    const sealed = encryptWithKey(secret, KEY);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain(base32Encode(secret));
    expect(decryptWithKey(sealed, KEY).equals(secret)).toBe(true);
  });

  it('refuses to encrypt when no key is configured', () => {
    expect(() => encryptWithKey(crypto.randomBytes(20), null)).toThrow(
      expect.objectContaining({ code: 'MFA_KEY_MISSING' })
    );
  });

  it('fails authentication when the ciphertext is altered', () => {
    const sealed = encryptWithKey(crypto.randomBytes(20), KEY);
    const parts = sealed.split(':');
    const data = Buffer.from(parts[3], 'base64');
    data[0] ^= 0xff;
    parts[3] = data.toString('base64');
    expect(() => decryptWithKey(parts.join(':'), KEY)).toThrow();
  });
});

describe('recovery codes', () => {
  it('produces eight distinct codes in the expected shape', () => {
    const codes = newRecoveryCodes(8);
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    for (const code of codes) expect(code).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
  });

  it('hashes the same code whatever case, spacing or dashes the user typed', () => {
    const canonical = hashRecoveryCode('abcde-fghjk');
    expect(hashRecoveryCode('ABCDE-FGHJK')).toBe(canonical);
    expect(hashRecoveryCode(' abcde fghjk ')).toBe(canonical);
    expect(hashRecoveryCode('abcdefghjk')).toBe(canonical);
  });
});
