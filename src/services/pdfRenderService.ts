import { createCanvas, DOMMatrix, Path2D } from '@napi-rs/canvas';

/**
 * Renders PDF pages to PNG thumbnails on the server, so the customer can see the
 * merged PDF before choosing settings. Uses the CommonJS build of pdfjs-dist 3.x.
 */
// pdfjs looks for these browser classes; @napi-rs/canvas provides them for Node.
const globals = globalThis as unknown as Record<string, unknown>;
globals.DOMMatrix ??= DOMMatrix;
globals.Path2D ??= Path2D;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js') as PdfJs;

interface PdfJs {
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfDocument> };
}

interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}

interface PdfPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: Record<string, unknown>): { promise: Promise<void> };
  cleanup(): void;
}

/** Canvas factory for pdfjs, backed by @napi-rs/canvas. */
const canvasFactory = {
  create(width: number, height: number) {
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext('2d') };
  },
  reset(target: { canvas: ReturnType<typeof createCanvas> | null }, width: number, height: number) {
    if (target.canvas) {
      target.canvas.width = width;
      target.canvas.height = height;
    }
  },
  destroy(target: { canvas: ReturnType<typeof createCanvas> | null; context: unknown }) {
    if (target.canvas) {
      target.canvas.width = 0;
      target.canvas.height = 0;
    }
    target.canvas = null;
    target.context = null;
  },
};

/** One PNG per page, scaled so each is `widthPx` wide. */
export async function renderPdfThumbnails(pdf: Buffer, widthPx = 320): Promise<Buffer[]> {
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdf),
    canvasFactory,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  }).promise;

  const thumbnails: Buffer[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: widthPx / base.width });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const context = canvas.getContext('2d');

      await page.render({ canvasContext: context, viewport }).promise;
      thumbnails.push(canvas.toBuffer('image/png'));
      page.cleanup();
    }
  } finally {
    await document.destroy();
  }
  return thumbnails;
}
