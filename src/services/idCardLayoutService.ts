import { PDFDocument, PDFImage } from 'pdf-lib';
import { PaperSize } from '../types/printJob';
import { jpegBytes, PAPER_POINTS, SourceFileError, SourceInput } from './mergeService';

/**
 * Puts a card's front and back side by side on one page, one side of the sheet.
 *
 * Front goes on the left, back on the right. Each card is printed at its true size,
 * an ID-1 card (Aadhaar, PAN, driving licence): 85.60 mm x 54.00 mm. Nothing is scaled up
 * to fill the page, so the printout matches the physical card. Each photo is fitted inside
 * its card rectangle with its proportions kept, and the page stays white around it.
 */

const MM_TO_PT = 72 / 25.4;

/** ISO/IEC 7810 ID-1 card, in points. */
export const ID_CARD_WIDTH_PT = 85.6 * MM_TO_PT;
export const ID_CARD_HEIGHT_PT = 54 * MM_TO_PT;

/** Space between the two cards. */
const GAP_PT = 10 * MM_TO_PT;

export interface CardRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where the front and back go on the paper, in points from the bottom-left corner.
 * Both cards sit on the same line, centred on the page.
 * Throws if the two cards do not fit side by side on the paper.
 */
export function idCardRects(paper: PaperSize): { front: CardRect; back: CardRect } {
  const page = PAPER_POINTS[paper];
  const totalWidth = ID_CARD_WIDTH_PT * 2 + GAP_PT;
  if (totalWidth > page.width) {
    throw new Error(`Two ID cards do not fit side by side on ${paper.toUpperCase()}`);
  }
  const left = (page.width - totalWidth) / 2;
  const y = (page.height - ID_CARD_HEIGHT_PT) / 2;
  return {
    front: { x: left, y, width: ID_CARD_WIDTH_PT, height: ID_CARD_HEIGHT_PT },
    back: {
      x: left + ID_CARD_WIDTH_PT + GAP_PT,
      y,
      width: ID_CARD_WIDTH_PT,
      height: ID_CARD_HEIGHT_PT,
    },
  };
}

/** The size a photo takes inside a card rectangle, keeping its proportions. */
export function fitInside(imageWidth: number, imageHeight: number, box: CardRect): CardRect {
  const scale = Math.min(box.width / imageWidth, box.height / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  };
}

async function embed(doc: PDFDocument, source: SourceInput): Promise<PDFImage> {
  if (source.mimeType !== 'image/png' && source.mimeType !== 'image/jpeg') {
    throw new SourceFileError(
      source.id,
      source.filename,
      'NOT_AN_IMAGE',
      `${source.filename} is not a photo. An ID card needs a PNG or JPG of each side.`
    );
  }
  try {
    return source.mimeType === 'image/png'
      ? await doc.embedPng(source.buffer)
      : await doc.embedJpg(jpegBytes(source.buffer));
  } catch {
    throw new SourceFileError(
      source.id,
      source.filename,
      'UNREADABLE',
      `${source.filename} could not be read. Re-save it as a ${source.mimeType === 'image/png' ? 'PNG' : 'JPG'} file and upload it again.`
    );
  }
}

/**
 * Builds the one-page PDF with the front and back of a card, on the given paper.
 * Throws SourceFileError if either file is not a readable photo.
 */
export async function buildIdCardPage(
  front: SourceInput,
  back: SourceInput,
  paper: PaperSize
): Promise<{ buffer: Buffer; pageCount: 1 }> {
  const rects = idCardRects(paper);
  const doc = await PDFDocument.create();
  const frontImage = await embed(doc, front);
  const backImage = await embed(doc, back);

  const page = doc.addPage([PAPER_POINTS[paper].width, PAPER_POINTS[paper].height]);
  for (const [image, box] of [
    [frontImage, rects.front],
    [backImage, rects.back],
  ] as const) {
    const at = fitInside(image.width, image.height, box);
    page.drawImage(image, at);
  }

  return { buffer: Buffer.from(await doc.save()), pageCount: 1 };
}
