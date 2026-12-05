import { PDFDocument, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { renderPdfThumbnails } from '../../src/services/pdfRenderService';

async function pdfWithBlockPages(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const first = doc.addPage([595.28, 841.89]);
  first.drawRectangle({ x: 50, y: 400, width: 300, height: 200, color: rgb(1, 0, 0) });
  doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

describe('renderPdfThumbnails', () => {
  it('renders one PNG per page at the requested width', async () => {
    const thumbs = await renderPdfThumbnails(await pdfWithBlockPages(), 320);

    expect(thumbs).toHaveLength(2);
    const meta = await sharp(thumbs[0]).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(320);
  });

  it('draws the page content, so the thumbnail is not blank', async () => {
    const [first] = await renderPdfThumbnails(await pdfWithBlockPages(), 320);
    const stats = await sharp(first).stats();
    // A red rectangle on white: the red channel stays high while green drops.
    expect(stats.channels[0].mean).toBeGreaterThan(stats.channels[1].mean + 5);
  });
});
