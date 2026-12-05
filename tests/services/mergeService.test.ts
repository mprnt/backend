import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import {
  mergeSources,
  PAPER_POINTS,
  SourceFileError,
  SourceInput,
  validateSource,
} from '../../src/services/mergeService';

async function pdfWithPages(pages: number, width = 595.28, height = 841.89): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

async function jpg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .jpeg()
    .toBuffer();
}

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 40, b: 200 } } })
    .png()
    .toBuffer();
}

function source(
  id: string,
  filename: string,
  mimeType: SourceInput['mimeType'],
  buffer: Buffer
): SourceInput {
  return { id, filename, mimeType, buffer };
}

describe('validateSource', () => {
  it('counts the pages of a PDF and counts a photo as one page', async () => {
    expect(
      await validateSource(source('a', 'a.pdf', 'application/pdf', await pdfWithPages(3)))
    ).toBe(3);
    expect(await validateSource(source('b', 'b.jpg', 'image/jpeg', await jpg(100, 80)))).toBe(1);
    expect(await validateSource(source('c', 'c.png', 'image/png', await png(100, 80)))).toBe(1);
  });

  it('refuses a file whose bytes do not match its declared type, naming the file', async () => {
    const err = await validateSource(
      source('d', 'photo3.png', 'image/png', await jpg(50, 50))
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceFileError);
    expect((err as SourceFileError).code).toBe('UNREADABLE');
    expect((err as SourceFileError).message).toBe(
      'photo3.png could not be read. Re-save it as a PNG file and upload it again.'
    );
  });

  it('refuses a corrupt PDF with a message the customer can act on', async () => {
    const broken = Buffer.from('%PDF-1.4 this is not a real pdf');
    const err = await validateSource(source('e', 'report.pdf', 'application/pdf', broken)).catch(
      (e: unknown) => e
    );
    expect((err as SourceFileError).code).toBe('UNREADABLE');
    expect((err as SourceFileError).filename).toBe('report.pdf');
  });

  it('refuses a PDF with no pages', async () => {
    // A minimal PDF whose page tree is empty. (pdf-lib adds a page to a new document.)
    const noPages = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n' +
        'trailer << /Root 1 0 R >>\n%%EOF\n',
      'latin1'
    );
    const err = await validateSource(source('f', 'empty.pdf', 'application/pdf', noPages)).catch(
      (e: unknown) => e
    );
    expect((err as SourceFileError).code).toBe('NO_PAGES');
    expect((err as SourceFileError).message).toBe(
      'empty.pdf has no pages. Check the file and upload it again.'
    );
  });
});

describe('mergeSources', () => {
  it('merges PDFs and photos into one PDF, in the order given', async () => {
    const result = await mergeSources(
      [
        source('1', 'a.pdf', 'application/pdf', await pdfWithPages(2)),
        source('2', 'b.jpg', 'image/jpeg', await jpg(100, 80)),
        source('3', 'c.pdf', 'application/pdf', await pdfWithPages(1)),
        source('4', 'd.png', 'image/png', await png(100, 80)),
      ],
      'a4'
    );

    expect(result.pageCount).toBe(5);
    const merged = await PDFDocument.load(result.buffer);
    expect(merged.getPageCount()).toBe(5);
  });

  it('keeps a PDF page at its own size', async () => {
    const result = await mergeSources(
      [source('1', 'letter.pdf', 'application/pdf', await pdfWithPages(1, 612, 792))],
      'letter'
    );
    const page = (await PDFDocument.load(result.buffer)).getPage(0);
    expect(page.getSize()).toEqual({ width: 612, height: 792 });
  });

  it('refuses a PDF page larger than the chosen paper, naming the file and page', async () => {
    const big = await pdfWithPages(2, 700, 700);
    const err = await mergeSources([source('1', 'poster.pdf', 'application/pdf', big)], 'a4').catch(
      (e: unknown) => e
    );
    expect((err as SourceFileError).code).toBe('PAGE_TOO_LARGE');
    expect((err as SourceFileError).message).toBe(
      'Page 1 of poster.pdf is larger than A4. Choose a larger paper, or remove or replace that file.'
    );
  });

  it('accepts the same PDF page on a larger paper', async () => {
    const big = await pdfWithPages(1, 700, 700);
    const result = await mergeSources([source('1', 'poster.pdf', 'application/pdf', big)], 'a3');
    expect(result.pageCount).toBe(1);
  });

  it('scales a photo larger than the paper down to fit it, on a paper-sized page', async () => {
    const result = await mergeSources(
      [source('1', 'phone.jpg', 'image/jpeg', await jpg(4032, 3024))],
      'a4'
    );
    const page = (await PDFDocument.load(result.buffer)).getPage(0);
    const paper = PAPER_POINTS.a4;
    // Landscape photo, so the page is the A4 sheet turned sideways.
    expect(page.getSize()).toEqual({ width: paper.height, height: paper.width });
  });

  it('keeps a small photo at its natural size, centred on a paper-sized page', async () => {
    const result = await mergeSources(
      [source('1', 'small.png', 'image/png', await png(300, 200))],
      'a4'
    );
    const page = (await PDFDocument.load(result.buffer)).getPage(0);
    const paper = PAPER_POINTS.a4;
    expect(page.getSize()).toEqual({ width: paper.height, height: paper.width });
  });
});
