import { PDFDocument, PDFImage, PDFPage } from 'pdf-lib';
import { PaperSize } from '../types/printJob';
import { canonicalDeclaredType, sniffUploadType, SniffedType } from '../utils/fileSignature';

/**
 * Merges a customer's source files (PDF, PNG, JPEG) into one PDF, in order.
 *
 * Rules (docs/MULTI_FILE_PRINT_SPEC.md):
 * - PDF pages are copied unchanged. A page larger than the chosen paper is refused.
 * - A photo that fits the paper is printed at its natural size, which assumes a
 *   screen resolution of 96 dpi. A photo larger than the paper is scaled down to
 *   fit it, keeping its proportions.
 * - Every photo page is the chosen paper size, with the photo centred on it.
 */

/** Points per pixel for images, at the assumed 96 dpi. */
const POINTS_PER_PIXEL = 72 / 96;

/**
 * JPEG bytes in their own memory, starting at offset 0. pdf-lib reads a JPEG from the start
 * of the whole ArrayBuffer, so a Buffer that is a slice of a pooled block (as file reads
 * and uploads often are) would be read from the wrong place and refused as unreadable.
 */
export function jpegBytes(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer);
}

/** Paper sizes in points, portrait width x height. */
export const PAPER_POINTS: Record<PaperSize, { width: number; height: number }> = {
  a4: { width: 595.28, height: 841.89 },
  a3: { width: 841.89, height: 1190.55 },
  letter: { width: 612, height: 792 },
};

const FIT_TOLERANCE_PT = 0.5;

export type SourceMimeType = SniffedType;

export interface SourceInput {
  id: string;
  filename: string;
  mimeType: SourceMimeType;
  buffer: Buffer;
}

export type SourceErrorCode =
  'PASSWORD_PROTECTED' | 'UNREADABLE' | 'NO_PAGES' | 'PAGE_TOO_LARGE' | 'NOT_AN_IMAGE';

/** A problem with one named file. The message is written for the customer to act on. */
export class SourceFileError extends Error {
  constructor(
    readonly sourceId: string,
    readonly filename: string,
    readonly code: SourceErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'SourceFileError';
  }
}

const TYPE_LABEL: Record<SourceMimeType, string> = {
  'application/pdf': 'PDF',
  'image/png': 'PNG',
  'image/jpeg': 'JPG',
};

function unreadable(source: SourceInput): SourceFileError {
  return new SourceFileError(
    source.id,
    source.filename,
    'UNREADABLE',
    `${source.filename} could not be read. Re-save it as a ${TYPE_LABEL[source.mimeType]} file and upload it again.`
  );
}

/** Whether a page of the given size fits the paper, in either orientation. */
export function fitsPaper(width: number, height: number, paper: PaperSize): boolean {
  const { width: w, height: h } = PAPER_POINTS[paper];
  const fitsPortrait = width <= w + FIT_TOLERANCE_PT && height <= h + FIT_TOLERANCE_PT;
  const fitsLandscape = width <= h + FIT_TOLERANCE_PT && height <= w + FIT_TOLERANCE_PT;
  return fitsPortrait || fitsLandscape;
}

/**
 * Checks that the file's bytes match its declared type, and that it can be read.
 * Returns how many pages it has (one for a photo). Throws SourceFileError otherwise.
 */
export async function validateSource(source: SourceInput): Promise<number> {
  const sniffed = sniffUploadType(source.buffer);
  if (!sniffed || sniffed !== canonicalDeclaredType(source.mimeType)) {
    throw unreadable(source);
  }

  if (sniffed === 'application/pdf') {
    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(source.buffer);
    } catch (error) {
      if (error instanceof Error && error.name === 'EncryptedPDFError') {
        throw new SourceFileError(
          source.id,
          source.filename,
          'PASSWORD_PROTECTED',
          `${source.filename} is password-protected. Remove the password in your PDF app and upload it again.`
        );
      }
      throw unreadable(source);
    }
    let pages: number;
    try {
      pages = doc.getPageCount();
    } catch {
      // pdf-lib can load a damaged file and still fail when its page tree is read.
      throw unreadable(source);
    }
    if (pages === 0) {
      throw new SourceFileError(
        source.id,
        source.filename,
        'NO_PAGES',
        `${source.filename} has no pages. Check the file and upload it again.`
      );
    }
    return pages;
  }

  try {
    const doc = await PDFDocument.create();
    if (sniffed === 'image/png') {
      await doc.embedPng(source.buffer);
    } else {
      await doc.embedJpg(jpegBytes(source.buffer));
    }
  } catch {
    throw unreadable(source);
  }
  return 1;
}

/** Which source file and page each page of the merged PDF came from. */
export interface MergedPage {
  sourceId: string;
  filename: string;
  /** Page number within its own file (1 for a photo). */
  pageInFile: number;
}

export interface MergeOptions {
  /**
   * Refuse PDF pages larger than the paper. On by default. The preview turns it off,
   * since the customer has not chosen a paper yet.
   */
  enforcePaper?: boolean;
}

/**
 * Merges the sources, in the order given, into one PDF on the chosen paper rules.
 * Throws SourceFileError for the first file that cannot be used.
 */
export async function mergeSources(
  sources: SourceInput[],
  paper: PaperSize,
  options: MergeOptions = {}
): Promise<{ buffer: Buffer; pageCount: number; pages: MergedPage[] }> {
  const enforcePaper = options.enforcePaper ?? true;
  const out = await PDFDocument.create();
  const paperSize = PAPER_POINTS[paper];
  const pages: MergedPage[] = [];

  for (const source of sources) {
    if (source.mimeType === 'application/pdf') {
      const src = await loadPdf(source);
      const copied = await out.copyPages(src, src.getPageIndices());
      copied.forEach((page: PDFPage, index: number) => {
        const { width, height } = page.getSize();
        if (enforcePaper && !fitsPaper(width, height, paper)) {
          throw new SourceFileError(
            source.id,
            source.filename,
            'PAGE_TOO_LARGE',
            `Page ${index + 1} of ${source.filename} is larger than ${paper.toUpperCase()}. Choose a larger paper, or remove or replace that file.`
          );
        }
        out.addPage(page);
        pages.push({ sourceId: source.id, filename: source.filename, pageInFile: index + 1 });
      });
      continue;
    }

    const image = await embedImage(out, source);

    const naturalWidth = image.width * POINTS_PER_PIXEL;
    const naturalHeight = image.height * POINTS_PER_PIXEL;

    // The page uses the paper, turned to suit the photo's shape.
    const landscape = naturalWidth > naturalHeight;
    const pageWidth = landscape ? paperSize.height : paperSize.width;
    const pageHeight = landscape ? paperSize.width : paperSize.height;

    // Keep natural size when it fits; otherwise scale down to fit, keeping proportions.
    const scale = Math.min(1, pageWidth / naturalWidth, pageHeight / naturalHeight);
    const drawWidth = naturalWidth * scale;
    const drawHeight = naturalHeight * scale;

    const page = out.addPage([pageWidth, pageHeight]);
    page.drawImage(image, {
      x: (pageWidth - drawWidth) / 2,
      y: (pageHeight - drawHeight) / 2,
      width: drawWidth,
      height: drawHeight,
    });
    pages.push({ sourceId: source.id, filename: source.filename, pageInFile: 1 });
  }

  const pageCount = out.getPageCount();
  if (pageCount === 0) {
    throw new Error('Nothing to merge');
  }

  const buffer = Buffer.from(await out.save());
  return { buffer, pageCount, pages };
}

async function embedImage(doc: PDFDocument, source: SourceInput): Promise<PDFImage> {
  try {
    return source.mimeType === 'image/png'
      ? await doc.embedPng(source.buffer)
      : await doc.embedJpg(jpegBytes(source.buffer));
  } catch {
    throw unreadable(source);
  }
}

async function loadPdf(source: SourceInput): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(source.buffer);
  } catch {
    throw unreadable(source);
  }
}
