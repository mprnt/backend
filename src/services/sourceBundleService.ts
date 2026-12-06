import crypto from 'crypto';
import { Database, db } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import {
  MAX_FILE_BYTES,
  MAX_FILES_PER_SESSION,
  MAX_PAGES_PER_PRINT,
  MAX_TOTAL_BYTES,
} from '../config/printLimits';
import { PaperSize } from '../types/printJob';
import { canonicalDeclaredType } from '../utils/fileSignature';
import logger from '../utils/logger';
import { storageService } from './storageService';
import { renderPdfThumbnails } from './pdfRenderService';
import {
  mergeSources,
  SourceFileError,
  SourceInput,
  SourceMimeType,
  validateSource,
} from './mergeService';
import { buildIdCardPage } from './idCardLayoutService';

/** Width of each preview thumbnail, in pixels. */
// Thumbnails are small: the preview shows them two to a row on a phone.
const PREVIEW_WIDTH_PX = 240;
// Thumbnails per source file, kept so a preview only renders files it has not seen.
// Keyed by file id and stored key, so a new upload never reuses another file's pages.
const PREVIEW_CACHE_LIMIT = 300;
const previewCache = new Map<string, Buffer[]>();

function cacheThumbnails(key: string, thumbs: Buffer[]): void {
  previewCache.delete(key);
  previewCache.set(key, thumbs);
  if (previewCache.size > PREVIEW_CACHE_LIMIT) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
}

export interface PreviewPage {
  pageNumber: number;
  filename: string;
  pageInFile: number;
  /** PNG as a data URL, ready for an <img> tag. */
  thumbnail: string;
}

/** The name of the merged PDF stored as the session's document. */
export const BUNDLE_FILENAME = 'print-bundle.pdf';

/** Background merges still running, by document id. Shared by every service instance. */
const pendingBuilds = new Map<string, Promise<void>>();

const ALLOWED_TYPES: SourceMimeType[] = ['application/pdf', 'image/png', 'image/jpeg'];

/** Which side of an ID card a file is, or null when it is not part of one. */
export type IdCardSide = 'front' | 'back';

export interface SourceFile {
  id: string;
  position: number;
  filename: string;
  fileType: SourceMimeType;
  sizeBytes: number;
  pageCount: number;
  idCardSide: IdCardSide | null;
}

/** Thrown when an ID card is chosen alongside other files. */
const ID_CARD_EXTRA_FILES_MESSAGE =
  'An ID card prints on its own. Remove the other files, or turn off the ID card layout.';

export interface AddResult {
  filename: string;
  ok: boolean;
  file?: SourceFile;
  error?: { code: string; message: string };
}

interface SourceRow {
  id: string;
  position: number;
  original_filename: string;
  file_type: SourceMimeType;
  file_size_bytes: string;
  page_count: number;
  s3_key: string;
  id_card_side: IdCardSide | null;
}

function toSourceFile(row: SourceRow): SourceFile {
  return {
    id: row.id,
    position: row.position,
    filename: row.original_filename,
    fileType: row.file_type,
    sizeBytes: Number(row.file_size_bytes),
    pageCount: row.page_count,
    idCardSide: row.id_card_side,
  };
}

/** The front and back of an ID card, when the session's files are exactly those two sides. */
interface IdCardPair {
  front: SourceRow;
  back: SourceRow;
}

function idCardPairOf(rows: SourceRow[]): IdCardPair | null {
  const front = rows.find((r) => r.id_card_side === 'front');
  const back = rows.find((r) => r.id_card_side === 'back');
  return front && back ? { front, back } : null;
}

/** An ID card prints alone: no other file may be in the session. */
function requireIdCardOnly(rows: SourceRow[]): void {
  if (rows.length !== 2) {
    throw new AppError(ID_CARD_EXTRA_FILES_MESSAGE, 400, 'ID_CARD_EXTRA_FILES');
  }
}

function inputFor(row: SourceRow, buffer: Buffer): SourceInput {
  return { id: row.id, filename: row.original_filename, mimeType: row.file_type, buffer };
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The files a customer adds to one print session, and the single merged PDF
 * built from them. Session ids are internal ids (print_sessions.id).
 */
export class SourceBundleService {
  constructor(private database: Database = db) {}

  async list(sessionId: string): Promise<SourceFile[]> {
    const result = await this.database.query<SourceRow>(
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key, id_card_side
         FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    return result.rows.map(toSourceFile);
  }

  async hasSources(sessionId: string): Promise<boolean> {
    const result = await this.database.query(
      `SELECT 1 FROM session_source_files WHERE session_id = $1 LIMIT 1`,
      [sessionId]
    );
    return result.rows.length > 0;
  }

  /**
   * Stores one file at the end of the session's order. The position is read and written
   * in one transaction under a lock for the session, so files sent at the same time
   * (the phone sends two at once) each get their own position.
   */
  private async insertAtNextPosition(
    sessionId: string,
    file: {
      originalFilename: string;
      fileType: SourceMimeType;
      sizeBytes: number;
      pageCount: number;
      s3Key: string;
    }
  ): Promise<{ id: string; position: number }> {
    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sources:${sessionId}`]);
      const result = await client.query<{ id: string; position: number }>(
        `INSERT INTO session_source_files
           (session_id, position, original_filename, file_type, file_size_bytes, page_count, s3_key)
         VALUES ($1,
                 (SELECT COALESCE(MAX(position), 0) + 1 FROM session_source_files WHERE session_id = $1),
                 $2, $3, $4, $5, $6)
         RETURNING id, position`,
        [
          sessionId,
          file.originalFilename,
          file.fileType,
          file.sizeBytes,
          file.pageCount,
          file.s3Key,
        ]
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Adds files in the order given. Each file is checked on its own, so one bad
   * file is reported by name and the others are still added.
   */
  async add(
    sessionId: string,
    files: Array<{ originalname: string; mimetype: string; size: number; buffer: Buffer }>
  ): Promise<AddResult[]> {
    const existing = await this.list(sessionId);
    let count = existing.length;
    let bytes = existing.reduce((sum, f) => sum + f.sizeBytes, 0);
    let pages = existing.reduce((sum, f) => sum + f.pageCount, 0);
    let nextPosition = existing.reduce((max, f) => Math.max(max, f.position), 0) + 1;

    const results: AddResult[] = [];
    const fail = (index: number, code: string, message: string) => {
      results[index] = { filename: files[index].originalname, ok: false, error: { code, message } };
    };

    // Phase 1: checks that do not depend on other files.
    const toValidate: { index: number; declared: SourceMimeType }[] = [];
    files.forEach((file, index) => {
      const filename = file.originalname;
      if (file.size > MAX_FILE_BYTES) {
        return fail(
          index,
          'FILE_TOO_LARGE',
          `${filename} is ${formatMb(file.size)}. The limit is ${formatMb(MAX_FILE_BYTES)} per file.`
        );
      }
      const declared = canonicalDeclaredType(file.mimetype) as SourceMimeType;
      if (!ALLOWED_TYPES.includes(declared)) {
        return fail(
          index,
          'UNSUPPORTED_TYPE',
          `${filename} is not a PDF, JPG or PNG file. Save it as one of those and upload it again.`
        );
      }
      toValidate.push({ index, declared });
    });

    // Phase 2: read every file at once. Each check is independent, so they run in parallel.
    const validated = await Promise.all(
      toValidate.map(async ({ index, declared }) => {
        const file = files[index];
        try {
          const pageCount = await validateSource({
            id: 'new',
            filename: file.originalname,
            mimeType: declared,
            buffer: file.buffer,
          });
          return { index, declared, pageCount, error: null };
        } catch (error) {
          if (error instanceof SourceFileError) return { index, declared, pageCount: 0, error };
          throw error;
        }
      })
    );

    // Phase 3: the limits that depend on earlier files are applied in upload order.
    const accepted: {
      index: number;
      declared: SourceMimeType;
      pageCount: number;
      position: number;
    }[] = [];
    for (const item of validated) {
      const file = files[item.index];
      const filename = file.originalname;
      if (item.error) {
        fail(item.index, item.error.code, item.error.message);
        continue;
      }
      if (count >= MAX_FILES_PER_SESSION) {
        fail(
          item.index,
          'TOO_MANY_FILES',
          `You can print up to ${MAX_FILES_PER_SESSION} files at a time. Remove a file to add another.`
        );
        continue;
      }
      if (bytes + file.size > MAX_TOTAL_BYTES) {
        fail(
          item.index,
          'TOTAL_TOO_LARGE',
          `${filename} would take your files over ${formatMb(MAX_TOTAL_BYTES)}. Remove a file before adding it.`
        );
        continue;
      }
      if (pages + item.pageCount > MAX_PAGES_PER_PRINT) {
        fail(
          item.index,
          'TOO_MANY_PAGES',
          `Your files would have ${pages + item.pageCount} pages. The limit is ${MAX_PAGES_PER_PRINT} pages per print.`
        );
        continue;
      }
      accepted.push({
        index: item.index,
        declared: item.declared,
        pageCount: item.pageCount,
        position: nextPosition,
      });
      nextPosition += 1;
      count += 1;
      bytes += file.size;
      pages += item.pageCount;
    }

    // Phase 4: store and record the accepted files in parallel. Positions were fixed above.
    await Promise.all(
      accepted.map(async (item) => {
        const file = files[item.index];
        const s3Key = storageService.generateFileKey(sessionId, file.originalname);
        await storageService.uploadFile(s3Key, file.buffer, item.declared);
        const inserted = await this.insertAtNextPosition(sessionId, {
          originalFilename: file.originalname,
          fileType: item.declared,
          sizeBytes: file.size,
          pageCount: item.pageCount,
          s3Key,
        });
        results[item.index] = {
          filename: file.originalname,
          ok: true,
          file: {
            id: inserted.id,
            position: inserted.position,
            filename: file.originalname,
            fileType: item.declared,
            sizeBytes: file.size,
            pageCount: item.pageCount,
            idCardSide: null,
          },
        };
      })
    );

    return results;
  }

  /**
   * Sets the print order. The list must name every file exactly once.
   * Runs in one transaction, with positions moved out of the way first, so the
   * unique position constraint is never broken part-way through.
   */
  async reorder(sessionId: string, orderedIds: string[]): Promise<SourceFile[]> {
    const current = await this.list(sessionId);
    const currentIds = new Set(current.map((f) => f.id));
    const requested = new Set(orderedIds);
    if (
      orderedIds.length !== current.length ||
      requested.size !== orderedIds.length ||
      [...requested].some((id) => !currentIds.has(id))
    ) {
      throw new AppError('The new order must list every file exactly once', 400, 'INVALID_ORDER');
    }

    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE session_source_files SET position = position + 100000 WHERE session_id = $1`,
        [sessionId]
      );
      await client.query(
        `UPDATE session_source_files AS s
            SET position = o.pos
           FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, pos)
          WHERE s.id = o.id AND s.session_id = $1`,
        [sessionId, orderedIds]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    return this.list(sessionId);
  }

  /**
   * Sets the layout for the session's files. `id_card` marks one file as the front and
   * one as the back of an ID card; `standard` clears the marks so each file prints in turn.
   * Both happen in one transaction, so the unique front/back constraint is never broken.
   */
  async setLayout(
    sessionId: string,
    layout: { kind: 'standard' } | { kind: 'id_card'; frontId: string; backId: string }
  ): Promise<SourceFile[]> {
    if (layout.kind === 'id_card') {
      const current = await this.list(sessionId);
      const front = current.find((f) => f.id === layout.frontId);
      const back = current.find((f) => f.id === layout.backId);
      if (!front || !back || layout.frontId === layout.backId) {
        throw new AppError('Choose one front and one back from this print', 400, 'INVALID_ID_CARD');
      }
      for (const file of [front, back]) {
        if (file.fileType === 'application/pdf') {
          throw new AppError(
            `${file.filename} is a PDF. An ID card needs a photo (PNG or JPG) of each side.`,
            400,
            'INVALID_ID_CARD'
          );
        }
      }
    }

    const client = await this.database.getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE session_source_files SET id_card_side = NULL WHERE session_id = $1`,
        [sessionId]
      );
      if (layout.kind === 'id_card') {
        await client.query(
          `UPDATE session_source_files SET id_card_side = 'front' WHERE id = $1 AND session_id = $2`,
          [layout.frontId, sessionId]
        );
        await client.query(
          `UPDATE session_source_files SET id_card_side = 'back' WHERE id = $1 AND session_id = $2`,
          [layout.backId, sessionId]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    return this.list(sessionId);
  }

  async remove(sessionId: string, sourceId: string): Promise<SourceFile[]> {
    const result = await this.database.query<{ s3_key: string }>(
      `DELETE FROM session_source_files WHERE id = $1 AND session_id = $2 RETURNING s3_key`,
      [sourceId, sessionId]
    );
    if (result.rows.length === 0) {
      throw new AppError('File not found in this print', 404, 'SOURCE_NOT_FOUND');
    }
    try {
      await storageService.deleteFile(result.rows[0].s3_key);
    } catch (error) {
      logger.warn('Could not delete a removed source file from storage', {
        sourceId,
        error: error instanceof Error ? error.message : error,
      });
    }
    return this.list(sessionId);
  }

  /**
   * The merged PDF as the customer will see it, one thumbnail per page, labelled with
   * its file. Nothing is stored and no job is made. Paper is not checked yet, because
   * the customer has not chosen one; the layout uses A4.
   */
  /**
   * The page list for the preview. With `withThumbnails` false, nothing is downloaded or
   * rendered: each page is listed from the stored page counts, with no image.
   */
  async preview(sessionId: string, withThumbnails = true): Promise<PreviewPage[]> {
    const rows = await this.database.query<SourceRow>(
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key, id_card_side
         FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    if (rows.rows.length === 0) {
      throw new AppError('Add at least one file to see a preview', 400, 'NO_SOURCE_FILES');
    }

    const pair = idCardPairOf(rows.rows);
    if (pair) {
      requireIdCardOnly(rows.rows);
      return this.previewIdCard(pair, withThumbnails);
    }

    if (!withThumbnails) {
      const quick: PreviewPage[] = [];
      for (const row of rows.rows) {
        for (let index = 0; index < row.page_count; index += 1) {
          quick.push({
            pageNumber: quick.length + 1,
            filename: row.original_filename,
            pageInFile: index + 1,
            thumbnail: '',
          });
        }
      }
      return quick;
    }

    const perFile = await this.thumbsFor(rows.rows);

    const pages: PreviewPage[] = [];
    for (const { row, thumbs } of perFile) {
      thumbs.forEach((thumb, index) => {
        pages.push({
          pageNumber: pages.length + 1,
          filename: row.original_filename,
          pageInFile: index + 1,
          thumbnail: `data:image/png;base64,${thumb.toString('base64')}`,
        });
      });
    }
    return pages;
  }

  /**
   * Merges the session's files, in order, into one PDF for the chosen paper, and
   * stores it as the session's document. Returns the document id to print.
   */
  /**
   * Records the merged document for the chosen paper and returns at once, with its page
   * count. The merge and upload run in the background; `ensureBuilt` waits for them, and
   * payment waits on that before any money is taken. The price never waits for the file.
   */
  async prepare(
    sessionId: string,
    paper: PaperSize
  ): Promise<{ documentId: string; pageCount: number }> {
    const jobExists = await this.database.query(
      `SELECT 1 FROM print_jobs WHERE session_id = $1 LIMIT 1`,
      [sessionId]
    );
    if (jobExists.rows.length > 0) {
      throw new AppError('Print job already created for this session', 400);
    }

    const rows = await this.database.query<SourceRow>(
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key, id_card_side
         FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    if (rows.rows.length === 0) {
      throw new AppError('Add at least one file before printing', 400, 'NO_SOURCE_FILES');
    }

    // An ID card is one page, front and back on it; any other files are refused.
    const pair = idCardPairOf(rows.rows);
    if (pair) requireIdCardOnly(rows.rows);
    const pageCount = pair ? 1 : rows.rows.reduce((sum, r) => sum + r.page_count, 0);
    if (pageCount > MAX_PAGES_PER_PRINT) {
      throw new AppError(
        `Your files have ${pageCount} pages. The limit is ${MAX_PAGES_PER_PRINT} pages per print.`,
        400,
        'TOO_MANY_PAGES'
      );
    }

    // Replace the previous build for this session. It is kept only while no job uses it.
    const previous = await this.database.query<{ s3_key: string }>(
      `DELETE FROM documents d
        WHERE d.session_id = $1 AND d.original_filename = $2
          AND NOT EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.document_id = d.id)
       RETURNING s3_key`,
      [sessionId, BUNDLE_FILENAME]
    );
    for (const old of previous.rows) {
      try {
        await storageService.deleteFile(old.s3_key);
      } catch {
        // Stored bytes that cannot be removed are harmless; the row is gone.
      }
    }

    const documentId = crypto.randomUUID();
    const s3Key = storageService.generateFileKey(sessionId, BUNDLE_FILENAME);
    // Size is 0 until the merged file exists; it is set when the build finishes.
    await this.database.query(
      `INSERT INTO documents
         (id, session_id, original_filename, file_type, file_size_bytes, s3_key, page_count, processed, uploaded_at)
       VALUES ($1, $2, $3, 'application/pdf', 0, $4, $5, false, CURRENT_TIMESTAMP)`,
      [documentId, sessionId, BUNDLE_FILENAME, s3Key, pageCount]
    );

    const build = this.materialize(documentId, s3Key, rows.rows, paper, pair).finally(() => {
      pendingBuilds.delete(documentId);
    });
    // A failure is kept for `ensureBuilt` to report; nothing is thrown here.
    build.catch(() => undefined);
    pendingBuilds.set(documentId, build);

    return { documentId, pageCount };
  }

  /** Merges the files in order and stores the result. Runs in the background. */
  private async materialize(
    documentId: string,
    s3Key: string,
    rows: SourceRow[],
    paper: PaperSize,
    pair: IdCardPair | null
  ): Promise<void> {
    // Downloads run in parallel; the merge keeps the stored order.
    const inputs: SourceInput[] = await Promise.all(
      rows.map(async (row) => inputFor(row, await storageService.getFile(row.s3_key)))
    );

    let merged: { buffer: Buffer; pageCount: number };
    try {
      merged = pair
        ? await buildIdCardPage(
            inputs.find((i) => i.id === pair.front.id)!,
            inputs.find((i) => i.id === pair.back.id)!,
            paper
          )
        : await mergeSources(inputs, paper);
    } catch (error) {
      if (error instanceof SourceFileError) {
        throw new AppError(error.message, 422, error.code);
      }
      throw error;
    }

    await storageService.uploadFile(s3Key, merged.buffer, 'application/pdf');

    const updated = await this.database.query(
      `UPDATE documents SET file_size_bytes = $2, processed = true, processed_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [documentId, merged.buffer.length]
    );
    if (updated.rowCount === 0) {
      // A newer build replaced this one before it finished; its file is not needed.
      await storageService.deleteFile(s3Key).catch(() => undefined);
      return;
    }

    logger.info('Merged print document built', {
      documentId,
      files: rows.length,
      pageCount: merged.pageCount,
      paper,
    });
  }

  /**
   * Resolves once the merged file for this document is stored. Throws if the build failed
   * or the document is not a finished bundle. Payment calls this before taking money.
   */
  async ensureBuilt(documentId: string): Promise<void> {
    const pending = pendingBuilds.get(documentId);
    if (pending) {
      try {
        await pending;
      } catch (error) {
        if (error instanceof AppError) throw error;
        logger.error('Merged print document failed', { documentId, error: String(error) });
        throw new AppError(
          'We could not prepare your document. Please review your files and try again.',
          500,
          'BUNDLE_NOT_READY'
        );
      }
    }
    const row = await this.database.query<{ processed: boolean }>(
      `SELECT processed FROM documents WHERE id = $1 AND original_filename = $2`,
      [documentId, BUNDLE_FILENAME]
    );
    if (row.rows.length === 0 || !row.rows[0].processed) {
      throw new AppError(
        'We could not prepare your document. Please review your files and try again.',
        500,
        'BUNDLE_NOT_READY'
      );
    }
  }

  /**
   * Thumbnails of each file's pages, rendered the way the file appears on its own.
   * Files are handled in parallel. A file whose thumbnails are cached is not downloaded again.
   */
  private async thumbsFor(rows: SourceRow[]): Promise<{ row: SourceRow; thumbs: Buffer[] }[]> {
    try {
      return await Promise.all(
        rows.map(async (row) => {
          const key = `${row.id}|${row.s3_key}|${PREVIEW_WIDTH_PX}`;
          const cached = previewCache.get(key);
          if (cached) return { row, thumbs: cached };

          const buffer = await storageService.getFile(row.s3_key);
          // One file on its own, rendered the same way it appears in the merged PDF.
          const single = await mergeSources([inputFor(row, buffer)], 'a4', { enforcePaper: false });
          const thumbs = await renderPdfThumbnails(single.buffer, PREVIEW_WIDTH_PX);
          cacheThumbnails(key, thumbs);
          return { row, thumbs };
        })
      );
    } catch (error) {
      if (error instanceof SourceFileError) {
        throw new AppError(error.message, 422, error.code);
      }
      throw error;
    }
  }

  /**
   * The first page of each file as a thumbnail, whatever the layout. The arrange screen
   * uses these to show each photo, even while the ID card layout is on.
   */
  async fileThumbnails(
    sessionId: string
  ): Promise<{ sourceId: string; filename: string; thumbnail: string }[]> {
    const rows = await this.database.query<SourceRow>(
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key, id_card_side
         FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    const perFile = await this.thumbsFor(rows.rows);
    return perFile.map(({ row, thumbs }) => ({
      sourceId: row.id,
      filename: row.original_filename,
      thumbnail: thumbs[0] ? `data:image/png;base64,${thumbs[0].toString('base64')}` : '',
    }));
  }

  /** The ID card as one preview page, rendered the way it will print on A4. */
  private async previewIdCard(pair: IdCardPair, withThumbnails: boolean): Promise<PreviewPage[]> {
    const label = `ID card: ${pair.front.original_filename} and ${pair.back.original_filename}`;
    if (!withThumbnails) {
      return [{ pageNumber: 1, filename: label, pageInFile: 1, thumbnail: '' }];
    }

    const [frontBuffer, backBuffer] = await Promise.all([
      storageService.getFile(pair.front.s3_key),
      storageService.getFile(pair.back.s3_key),
    ]);
    let card: { buffer: Buffer };
    try {
      card = await buildIdCardPage(
        inputFor(pair.front, frontBuffer),
        inputFor(pair.back, backBuffer),
        'a4'
      );
    } catch (error) {
      if (error instanceof SourceFileError) {
        throw new AppError(error.message, 422, error.code);
      }
      throw error;
    }
    const [thumb] = await renderPdfThumbnails(card.buffer, PREVIEW_WIDTH_PX);
    return [
      {
        pageNumber: 1,
        filename: label,
        pageInFile: 1,
        thumbnail: `data:image/png;base64,${thumb.toString('base64')}`,
      },
    ];
  }

  /** Prepares and waits for the merged file. Used where the file is needed straight away. */
  async build(
    sessionId: string,
    paper: PaperSize
  ): Promise<{ documentId: string; pageCount: number }> {
    const built = await this.prepare(sessionId, paper);
    await this.ensureBuilt(built.documentId);
    return built;
  }
}

export const sourceBundleService = new SourceBundleService();
