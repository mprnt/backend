/**
 * Files sent at the same time must each get their own position in the session's order.
 *
 * Real PostgreSQL. Runs only when TEST_DATABASE_URL is set and names a test database.
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { Database } from '../../src/config/database';
import { SourceBundleService } from '../../src/services/sourceBundleService';

const DB_URL = process.env.TEST_DATABASE_URL;

function suiteFor(): jest.Describe {
  if (!DB_URL) return describe.skip;
  const name = new URL(DB_URL).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run: "${name}" is not a test database`);
  }
  return describe;
}

suiteFor()('source file positions (real database)', () => {
  let pool: Pool;
  let service: SourceBundleService;

  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL });
    const adapter = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as never),
      getClient: () => pool.connect(),
    } as unknown as Database;
    service = new SourceBundleService(adapter);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE session_source_files, print_sessions, kiosks RESTART IDENTITY CASCADE`
    );
  });

  async function session(): Promise<string> {
    const kiosk = await pool.query<{ id: string }>(
      `INSERT INTO kiosks (kiosk_id, location, name) VALUES ($1, 'Test', 'Kiosk') RETURNING id`,
      [`K${randomUUID().slice(0, 6)}`]
    );
    const s = await pool.query<{ id: string }>(
      `INSERT INTO print_sessions (session_id, kiosk_id) VALUES ($1, $2) RETURNING id`,
      [`S-${randomUUID().replace(/-/g, '').slice(0, 16)}`, kiosk.rows[0].id]
    );
    return s.rows[0].id;
  }

  it('six files sent at once get positions 1 to 6, with no gaps or repeats', async () => {
    const sessionId = await session();
    const insert = (i: number) =>
      (
        service as unknown as {
          insertAtNextPosition: (
            id: string,
            file: {
              originalFilename: string;
              fileType: string;
              sizeBytes: number;
              pageCount: number;
              s3Key: string;
            }
          ) => Promise<{ id: string; position: number }>;
        }
      ).insertAtNextPosition(sessionId, {
        originalFilename: `photo-${i}.jpg`,
        fileType: 'image/jpeg',
        sizeBytes: 1000,
        pageCount: 1,
        s3Key: `key-${i}-${randomUUID()}`,
      });

    const results = await Promise.all([1, 2, 3, 4, 5, 6].map(insert));

    const positions = results.map((r) => r.position).sort((a, b) => a - b);
    expect(positions).toEqual([1, 2, 3, 4, 5, 6]);

    const stored = await pool.query<{ position: number }>(
      `SELECT position FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    expect(stored.rows.map((r) => r.position)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
