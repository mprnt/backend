import sharp from 'sharp';
import { SourceBundleService } from '../../src/services/sourceBundleService';

/** One row as the session_source_files table returns it. */
interface Row {
  id: string;
  position: number;
  original_filename: string;
  file_type: string;
  file_size_bytes: string;
  page_count: number;
  s3_key: string;
  id_card_side: 'front' | 'back' | null;
}

function row(
  id: string,
  position: number,
  filename: string,
  type: string,
  side: Row['id_card_side'] = null
): Row {
  return {
    id,
    position,
    original_filename: filename,
    file_type: type,
    file_size_bytes: '1000',
    page_count: 1,
    s3_key: `key-${id}`,
    id_card_side: side,
  };
}

/** A fake database: SELECTs return the given rows; the layout transaction is recorded. */
function fakeDb(rows: Row[]) {
  const statements: string[] = [];
  const query = jest.fn(async (text: string) => {
    statements.push(text);
    if (text.includes('FROM session_source_files')) return { rows, rowCount: rows.length };
    return { rows: [], rowCount: 0 };
  });
  const client = {
    query: jest.fn(async (text: string) => {
      statements.push(text);
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  };
  return { query, getClient: jest.fn(async () => client), statements, client };
}

const SESSION = 'session-1';

describe('setLayout (ID card)', () => {
  it('marks one front and one back photo in a transaction', async () => {
    const db = fakeDb([
      row('a', 1, 'front.jpg', 'image/jpeg'),
      row('b', 2, 'back.png', 'image/png'),
    ]);
    const service = new SourceBundleService(db as never);

    await service.setLayout(SESSION, { kind: 'id_card', frontId: 'a', backId: 'b' });

    expect(db.client.query).toHaveBeenCalledWith('BEGIN');
    expect(db.client.query).toHaveBeenCalledWith('COMMIT');
    const marks = db.client.query.mock.calls.map((c) => c[0]);
    expect(marks.some((s) => s.includes("'front'"))).toBe(true);
    expect(marks.some((s) => s.includes("'back'"))).toBe(true);
    expect(db.client.release).toHaveBeenCalled();
  });

  it('refuses a PDF as a side, and names the file', async () => {
    const db = fakeDb([
      row('a', 1, 'front.pdf', 'application/pdf'),
      row('b', 2, 'back.jpg', 'image/jpeg'),
    ]);
    const service = new SourceBundleService(db as never);

    await expect(
      service.setLayout(SESSION, { kind: 'id_card', frontId: 'a', backId: 'b' })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_ID_CARD',
      message: expect.stringContaining('front.pdf'),
    });
  });

  it('refuses the same file as both sides, and a file not in this session', async () => {
    const db = fakeDb([row('a', 1, 'front.jpg', 'image/jpeg')]);
    const service = new SourceBundleService(db as never);

    await expect(
      service.setLayout(SESSION, { kind: 'id_card', frontId: 'a', backId: 'a' })
    ).rejects.toMatchObject({
      code: 'INVALID_ID_CARD',
    });
    await expect(
      service.setLayout(SESSION, { kind: 'id_card', frontId: 'a', backId: 'zzz' })
    ).rejects.toMatchObject({
      code: 'INVALID_ID_CARD',
    });
  });

  it('standard layout clears the marks', async () => {
    const db = fakeDb([row('a', 1, 'front.jpg', 'image/jpeg', 'front')]);
    const service = new SourceBundleService(db as never);

    await service.setLayout(SESSION, { kind: 'standard' });

    const marks = db.client.query.mock.calls.map((c) => c[0]);
    expect(marks.some((s) => s.includes('SET id_card_side = NULL'))).toBe(true);
    expect(marks.some((s) => s.includes("'front'"))).toBe(false);
  });
});

describe('preview of an ID card', () => {
  it('shows one page for the front and back pair', async () => {
    const jpg = await sharp({
      create: { width: 800, height: 500, channels: 3, background: '#2255cc' },
    })
      .jpeg()
      .toBuffer();
    const db = fakeDb([
      row('a', 1, 'front.jpg', 'image/jpeg', 'front'),
      row('b', 2, 'back.jpg', 'image/jpeg', 'back'),
    ]);
    const storage = await import('../../src/services/storageService');
    jest.spyOn(storage.storageService, 'getFile').mockResolvedValue(jpg);
    const service = new SourceBundleService(db as never);

    const pages = await service.preview(SESSION, false);

    expect(pages).toHaveLength(1);
    expect(pages[0].filename).toBe('ID card: front.jpg and back.jpg');
    jest.restoreAllMocks();
  });

  it('refuses an ID card that has another file in the print', async () => {
    const db = fakeDb([
      row('a', 1, 'front.jpg', 'image/jpeg', 'front'),
      row('b', 2, 'back.jpg', 'image/jpeg', 'back'),
      row('c', 3, 'extra.jpg', 'image/jpeg'),
    ]);
    const service = new SourceBundleService(db as never);

    await expect(service.preview(SESSION, false)).rejects.toMatchObject({
      code: 'ID_CARD_EXTRA_FILES',
      statusCode: 400,
    });
  });
});
