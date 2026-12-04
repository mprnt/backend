import type { PaperSize, PrintSettings } from '../types/printJob';

/**
 * Paper type used when a request names only a size (older clients). Matches the
 * plain types seeded by migration 028.
 */
export const DEFAULT_PAPER_TYPE_BY_SIZE: Record<PaperSize, string> = {
  a4: 'A4_PLAIN',
  a3: 'A3_PLAIN',
  letter: 'LETTER_PLAIN',
};

/** The catalogue code a job's settings resolve to before the catalogue is checked. */
export function requestedPaperTypeCode(
  settings: Pick<PrintSettings, 'paperType' | 'paperSize'>
): string {
  return settings.paperType ?? DEFAULT_PAPER_TYPE_BY_SIZE[settings.paperSize ?? 'a4'];
}
