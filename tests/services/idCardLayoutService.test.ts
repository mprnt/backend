import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import {
  buildIdCardPage,
  fitInside,
  ID_CARD_HEIGHT_PT,
  ID_CARD_WIDTH_PT,
  idCardRects,
} from '../../src/services/idCardLayoutService';
import { PAPER_POINTS, SourceFileError, SourceInput } from '../../src/services/mergeService';

async function jpg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .jpeg()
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

describe('ID card geometry', () => {
  it('uses the ID-1 card size: 85.6 mm by 54 mm', () => {
    expect(ID_CARD_WIDTH_PT).toBeCloseTo(242.65, 1);
    expect(ID_CARD_HEIGHT_PT).toBeCloseTo(153.07, 1);
  });

  it('puts the front on the left and the back on the right, on one line, centred on A4', () => {
    const { front, back } = idCardRects('a4');
    const page = PAPER_POINTS.a4;

    expect(front.x).toBeLessThan(back.x);
    expect(front.y).toBeCloseTo(back.y, 5);
    expect(front.width).toBeCloseTo(ID_CARD_WIDTH_PT, 5);
    expect(back.width).toBeCloseTo(ID_CARD_WIDTH_PT, 5);

    const left = front.x;
    const right = back.x + back.width;
    expect(left).toBeGreaterThan(0);
    expect(right).toBeLessThan(page.width);
    expect(left).toBeCloseTo(page.width - right, 5);
    expect(front.y).toBeCloseTo((page.height - front.height) / 2, 5);
  });

  it('keeps the two cards apart', () => {
    const { front, back } = idCardRects('a4');
    expect(back.x - (front.x + front.width)).toBeGreaterThan(0);
  });

  it('fits a photo inside its card box without distorting it', () => {
    const box = { x: 0, y: 0, width: 200, height: 100 };

    const wide = fitInside(400, 200, box);
    expect(wide.width / wide.height).toBeCloseTo(2, 5);
    expect(wide.width).toBeLessThanOrEqual(200);
    expect(wide.x).toBeCloseTo(0, 5);

    const tall = fitInside(100, 400, box);
    expect(tall.width / tall.height).toBeCloseTo(0.25, 5);
    expect(tall.height).toBeLessThanOrEqual(100);
    expect(tall.x).toBeGreaterThan(0);
    expect(tall.x + tall.width).toBeLessThan(200);
  });
});

describe('buildIdCardPage', () => {
  it('reads a JPEG that is a slice of a larger buffer, as uploads and file reads often are', async () => {
    const jpeg = await jpg(300, 200);
    const slice = Buffer.concat([Buffer.alloc(7), jpeg]).subarray(7);
    const front = source('f', 'front.jpg', 'image/jpeg', slice);
    const back = source('b', 'back.jpg', 'image/jpeg', await jpg(300, 200));

    const { pageCount } = await buildIdCardPage(front, back, 'a4');
    expect(pageCount).toBe(1);
  });

  it('makes one A4 page with both sides on it', async () => {
    const front = source('f', 'aadhaar-front.jpg', 'image/jpeg', await jpg(1000, 640));
    const back = source('b', 'aadhaar-back.jpg', 'image/jpeg', await jpg(1000, 640));

    const { buffer, pageCount } = await buildIdCardPage(front, back, 'a4');
    const doc = await PDFDocument.load(buffer);

    expect(pageCount).toBe(1);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect(width).toBeCloseTo(PAPER_POINTS.a4.width, 1);
    expect(height).toBeCloseTo(PAPER_POINTS.a4.height, 1);
  });

  it('refuses a PDF in place of a photo, and names the file', async () => {
    const pdf = Buffer.from(await (await PDFDocument.create()).save());
    const front = source('f', 'front.pdf', 'application/pdf', pdf);
    const back = source('b', 'back.jpg', 'image/jpeg', await jpg(100, 60));

    const error = await buildIdCardPage(front, back, 'a4').catch((e) => e);
    expect(error).toBeInstanceOf(SourceFileError);
    expect(error.code).toBe('NOT_AN_IMAGE');
    expect(error.filename).toBe('front.pdf');
  });

  it('refuses a file that is not a readable photo', async () => {
    const front = source('f', 'front.jpg', 'image/jpeg', Buffer.from('not an image'));
    const back = source('b', 'back.jpg', 'image/jpeg', await jpg(100, 60));

    const error = await buildIdCardPage(front, back, 'a4').catch((e) => e);
    expect(error).toBeInstanceOf(SourceFileError);
    expect(error.code).toBe('UNREADABLE');
  });
});
