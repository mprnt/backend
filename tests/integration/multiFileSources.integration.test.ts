/**
 * Multi-file print against a real PostgreSQL. Storage is replaced with an in-memory
 * map, so only the database and the merge are real.
 * Runs only when TEST_DATABASE_URL is set, against a database whose name contains "test".
 */
import { Pool } from 'pg';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { SourceBundleService } from '../../src/services/sourceBundleService';
import { storageService } from '../../src/services/storageService';
import type { Database } from '../../src/config/database';

const DB_URL = process.env.TEST_DATABASE_URL;

function suiteFor(): jest.Describe {
  if (!DB_URL) return describe.skip;
  const name = new URL(DB_URL).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run: "${name}" is not a test database`);
  }
  return describe;
}

async function pdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([595.28, 841.89]);
  return Buffer.from(await doc.save());
}

async function jpg(): Promise<Buffer> {
  return sharp({
    create: { width: 120, height: 90, channels: 3, background: { r: 1, g: 2, b: 3 } },
  })
    .jpeg()
    .toBuffer();
}

function upload(name: string, mimetype: string, buffer: Buffer) {
  return { originalname: name, mimetype, size: buffer.length, buffer };
}

suiteFor()('multi-file print sources (real database)', () => {
  let pool: Pool;
  let service: SourceBundleService;
  let sessionId: string;
  const stored = new Map<string, Buffer>();

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    service = new SourceBundleService(adapter);

    jest.spyOn(storageService, 'uploadFile').mockImplementation(async (key, buffer) => {
      stored.set(key, buffer);
      return key;
    });
    jest.spyOn(storageService, 'getFile').mockImplementation(async (key) => {
      const found = stored.get(key);
      if (!found) throw new Error(`missing ${key}`);
      return found;
    });
    jest.spyOn(storageService, 'deleteFile').mockImplementation(async (key) => {
      stored.delete(key);
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await pool.end();
  });

  beforeEach(async () => {
    stored.clear();
    await pool.query(
      `TRUNCATE session_source_files, documents, print_sessions RESTART IDENTITY CASCADE`
    );
    const s = await pool.query<{ id: string }>(
      `INSERT INTO print_sessions (session_id) VALUES ($1) RETURNING id`,
      [`S-${Math.random().toString(36).slice(2, 12)}`]
    );
    sessionId = s.rows[0].id;
  });

  it('adds mixed PDF and photo files in order, and reports a bad file by name without stopping the rest', async () => {
    const results = await service.add(sessionId, [
      upload('notes.pdf', 'application/pdf', await pdf(2)),
      upload('photo.jpg', 'image/jpg', await jpg()),
      upload('broken.pdf', 'application/pdf', Buffer.from('%PDF-1.4 not really')),
      upload('scan.jpeg', 'image/jpeg', await jpg()),
    ]);

    expect(results.map((r) => r.ok)).toEqual([true, true, false, true]);
    expect(results[2].error?.code).toBe('UNREADABLE');
    expect(results[2].error?.message).toContain('broken.pdf could not be read');

    const files = await service.list(sessionId);
    expect(files.map((f) => f.filename)).toEqual(['notes.pdf', 'photo.jpg', 'scan.jpeg']);
    expect(files.map((f) => f.position)).toEqual([1, 2, 3]);
  });

  it('reorders files, including swapping two that hold neighbouring positions', async () => {
    await service.add(sessionId, [
      upload('a.pdf', 'application/pdf', await pdf(1)),
      upload('b.jpg', 'image/jpeg', await jpg()),
      upload('c.pdf', 'application/pdf', await pdf(1)),
    ]);
    const [a, b, c] = await service.list(sessionId);

    const reordered = await service.reorder(sessionId, [b.id, a.id, c.id]);
    expect(reordered.map((f) => f.filename)).toEqual(['b.jpg', 'a.pdf', 'c.pdf']);
  });

  it('refuses an order that leaves a file out', async () => {
    await service.add(sessionId, [upload('a.pdf', 'application/pdf', await pdf(1))]);
    await expect(service.reorder(sessionId, [])).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_ORDER',
    });
  });

  it('refuses an eleventh file', async () => {
    const batch = [];
    for (let i = 0; i < 10; i += 1)
      batch.push(upload(`p${i}.pdf`, 'application/pdf', await pdf(1)));
    await service.add(sessionId, batch);

    const [extra] = await service.add(sessionId, [
      upload('p10.pdf', 'application/pdf', await pdf(1)),
    ]);
    expect(extra.ok).toBe(false);
    expect(extra.error?.code).toBe('TOO_MANY_FILES');
    expect(await service.list(sessionId)).toHaveLength(10);
  });

  it('builds one merged document in the chosen order, and rebuilding replaces it', async () => {
    await service.add(sessionId, [
      upload('a.pdf', 'application/pdf', await pdf(2)),
      upload('b.jpg', 'image/jpeg', await jpg()),
    ]);

    const first = await service.build(sessionId, 'a4');
    expect(first.pageCount).toBe(3);

    const second = await service.build(sessionId, 'a4');
    expect(second.documentId).not.toBe(first.documentId);

    const docs = await pool.query<{ id: string; page_count: number }>(
      `SELECT id, page_count FROM documents WHERE session_id = $1 AND original_filename = 'print-bundle.pdf'`,
      [sessionId]
    );
    expect(docs.rows).toEqual([{ id: second.documentId, page_count: 3 }]);
  });

  it('removing a file changes what is merged', async () => {
    await service.add(sessionId, [
      upload('a.pdf', 'application/pdf', await pdf(2)),
      upload('b.pdf', 'application/pdf', await pdf(4)),
    ]);
    const [, b] = await service.list(sessionId);

    await service.remove(sessionId, b.id);
    const built = await service.build(sessionId, 'a4');
    expect(built.pageCount).toBe(2);
  });

  it('previews every page with its file and page number, and stores nothing', async () => {
    await service.add(sessionId, [
      upload('a.pdf', 'application/pdf', await pdf(2)),
      upload('b.jpg', 'image/jpeg', await jpg()),
    ]);

    const pages = await service.preview(sessionId);

    expect(pages.map((p) => [p.filename, p.pageInFile])).toEqual([
      ['a.pdf', 1],
      ['a.pdf', 2],
      ['b.jpg', 1],
    ]);
    expect(pages.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    expect(pages.every((p) => p.thumbnail.startsWith('data:image/png;base64,'))).toBe(true);

    const docs = await pool.query(`SELECT 1 FROM documents WHERE session_id = $1`, [sessionId]);
    expect(docs.rows).toHaveLength(0);
  });

  it('previews a PDF page larger than A4 without refusing it, since no paper is chosen yet', async () => {
    await service.add(sessionId, [
      upload(
        'poster.pdf',
        'application/pdf',
        await (async () => {
          const doc = await PDFDocument.create();
          doc.addPage([900, 900]);
          return Buffer.from(await doc.save());
        })()
      ),
    ]);

    const pages = await service.preview(sessionId);
    expect(pages).toHaveLength(1);
  });

  it('prepare returns the page count at once, and ensureBuilt waits until the merged file is stored', async () => {
    await service.add(sessionId, [
      upload('a.pdf', 'application/pdf', await pdf(2)),
      upload('b.jpg', 'image/jpeg', await jpg()),
    ]);

    const prepared = await service.prepare(sessionId, 'a4');
    expect(prepared.pageCount).toBe(3);

    await service.ensureBuilt(prepared.documentId);
    const rows = await pool.query<{ processed: boolean; file_size_bytes: string }>(
      `SELECT processed, file_size_bytes FROM documents WHERE id = $1`,
      [prepared.documentId]
    );
    expect(rows.rows[0].processed).toBe(true);
    expect(Number(rows.rows[0].file_size_bytes)).toBeGreaterThan(0);
  });

  it('ensureBuilt refuses a document that was never built', async () => {
    await expect(service.ensureBuilt('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject(
      {
        code: 'BUNDLE_NOT_READY',
      }
    );
  });

  it('refuses to build with no files', async () => {
    await expect(service.build(sessionId, 'a4')).rejects.toMatchObject({
      statusCode: 400,
      code: 'NO_SOURCE_FILES',
    });
  });
});
