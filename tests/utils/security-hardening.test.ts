import { sniffUploadType, canonicalDeclaredType } from '../../src/utils/fileSignature';
import { allowsDevelopmentEndpoints } from '../../src/config/environment';

describe('upload content sniffing (BE-10)', () => {
  it('recognises the three printable types by their leading bytes', () => {
    expect(sniffUploadType(Buffer.from('%PDF-1.7\n...'))).toBe('application/pdf');
    expect(
      sniffUploadType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))
    ).toBe('image/png');
    expect(sniffUploadType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe('image/jpeg');
  });

  it('rejects content that only claims to be a printable type', () => {
    expect(sniffUploadType(Buffer.from('<html><script>x</script></html>'))).toBeNull();
    expect(sniffUploadType(Buffer.from('%PD'))).toBeNull();
    expect(sniffUploadType(Buffer.alloc(0))).toBeNull();
  });

  it('treats image/jpg as image/jpeg', () => {
    expect(canonicalDeclaredType('image/jpg')).toBe('image/jpeg');
    expect(canonicalDeclaredType('application/pdf')).toBe('application/pdf');
  });
});

describe('development endpoint gate (BE-03)', () => {
  it('is open only for development and test', () => {
    expect(allowsDevelopmentEndpoints('development')).toBe(true);
    expect(allowsDevelopmentEndpoints('test')).toBe(true);
  });

  it('is closed for production, staging, misspellings and an unset value', () => {
    expect(allowsDevelopmentEndpoints('production')).toBe(false);
    expect(allowsDevelopmentEndpoints('staging')).toBe(false);
    expect(allowsDevelopmentEndpoints('prod')).toBe(false);
    expect(allowsDevelopmentEndpoints('')).toBe(false);
  });
});
