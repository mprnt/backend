/**
 * Content sniffing for customer uploads (BE-10).
 *
 * The multipart Content-Type is chosen by the client, so it is checked against
 * the file's leading bytes before anything is stored or parsed. Only the three
 * types the kiosk prints are recognised.
 */

export type SniffedType = 'application/pdf' | 'image/png' | 'image/jpeg';

const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** The type the leading bytes actually describe, or null if none of the allowed types. */
export function sniffUploadType(buffer: Buffer): SniffedType | null {
  if (buffer.length >= PDF_MAGIC.length && buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    return 'application/pdf';
  }
  if (buffer.length >= PNG_MAGIC.length && buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return 'image/png';
  }
  if (
    buffer.length >= JPEG_MAGIC.length &&
    buffer.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)
  ) {
    return 'image/jpeg';
  }
  return null;
}

/** Declared types that name the same format (`image/jpg` is a common non-standard alias). */
export function canonicalDeclaredType(declared: string): string {
  return declared.toLowerCase() === 'image/jpg' ? 'image/jpeg' : declared.toLowerCase();
}
