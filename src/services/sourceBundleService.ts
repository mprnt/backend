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

/** Width of each preview thumbnail, in pixels. */
const PREVIEW_WIDTH_PX = 320;

export interface PreviewPage {
  pageNumber: number;
  filename: string;
  pageInFile: number;
  /** PNG as a data URL, ready for an <img> tag. */
  thumbnail: string;
}

/** The name of the merged PDF stored as the session's document. */
export const BUNDLE_FILENAME = 'print-bundle.pdf';

const ALLOWED_TYPES: SourceMimeType[] = ['application/pdf', 'image/png', 'image/jpeg'];

export interface SourceFile {
  id: string;
  position: number;
  filename: string;
  fileType: SourceMimeType;
  sizeBytes: number;
  pageCount: number;
}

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
}

function toSourceFile(row: SourceRow): SourceFile {
  return {
    id: row.id,
    position: row.position,
    filename: row.original_filename,
    fileType: row.file_type,
    sizeBytes: Number(row.file_size_bytes),
    pageCount: row.page_count,
  };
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
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key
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

    for (const file of files) {
      const filename = file.originalname;
      const fail = (code: string, message: string) =>
        results.push({ filename, ok: false, error: { code, message } });

      if (count >= MAX_FILES_PER_SESSION) {
        fail(
          'TOO_MANY_FILES',
          `You can print up to ${MAX_FILES_PER_SESSION} files at a time. Remove a file to add another.`
        );
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        fail(
          'FILE_TOO_LARGE',
          `${filename} is ${formatMb(file.size)}. The limit is ${formatMb(MAX_FILE_BYTES)} per file.`
        );
        continue;
      }
      if (bytes + file.size > MAX_TOTAL_BYTES) {
        fail(
          'TOTAL_TOO_LARGE',
          `${filename} would take your files over ${formatMb(MAX_TOTAL_BYTES)}. Remove a file before adding it.`
        );
        continue;
      }

      const declared = canonicalDeclaredType(file.mimetype) as SourceMimeType;
      if (!ALLOWED_TYPES.includes(declared)) {
        fail(
          'UNSUPPORTED_TYPE',
          `${filename} is not a PDF, JPG or PNG file. Save it as one of those and upload it again.`
        );
        continue;
      }

      let pageCount: number;
      try {
        pageCount = await validateSource({
          id: 'new',
          filename,
          mimeType: declared,
          buffer: file.buffer,
        });
      } catch (error) {
        if (error instanceof SourceFileError) {
          fail(error.code, error.message);
          continue;
        }
        throw error;
      }

      if (pages + pageCount > MAX_PAGES_PER_PRINT) {
        fail(
          'TOO_MANY_PAGES',
          `Your files would have ${pages + pageCount} pages. The limit is ${MAX_PAGES_PER_PRINT} pages per print.`
        );
        continue;
      }

      const s3Key = storageService.generateFileKey(sessionId, filename);
      await storageService.uploadFile(s3Key, file.buffer, declared);

      const inserted = await this.database.query<{ id: string }>(
        `INSERT INTO session_source_files
           (session_id, position, original_filename, file_type, file_size_bytes, page_count, s3_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [sessionId, nextPosition, filename, declared, file.size, pageCount, s3Key]
      );

      const saved: SourceFile = {
        id: inserted.rows[0].id,
        position: nextPosition,
        filename,
        fileType: declared,
        sizeBytes: file.size,
        pageCount,
      };
      results.push({ filename, ok: true, file: saved });

      nextPosition += 1;
      count += 1;
      bytes += file.size;
      pages += pageCount;
    }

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
  async preview(sessionId: string): Promise<PreviewPage[]> {
    const rows = await this.database.query<SourceRow>(
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key
         FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    if (rows.rows.length === 0) {
      throw new AppError('Add at least one file to see a preview', 400, 'NO_SOURCE_FILES');
    }

    const inputs: SourceInput[] = [];
    for (const row of rows.rows) {
      inputs.push({
        id: row.id,
        filename: row.original_filename,
        mimeType: row.file_type,
        buffer: await storageService.getFile(row.s3_key),
      });
    }

    let merged: Awaited<ReturnType<typeof mergeSources>>;
    try {
      merged = await mergeSources(inputs, 'a4', { enforcePaper: false });
    } catch (error) {
      if (error instanceof SourceFileError) {
        throw new AppError(error.message, 422, error.code);
      }
      throw error;
    }

    const thumbnails = await renderPdfThumbnails(merged.buffer, PREVIEW_WIDTH_PX);
    return merged.pages.map((page, index) => ({
      pageNumber: index + 1,
      filename: page.filename,
      pageInFile: page.pageInFile,
      thumbnail: `data:image/png;base64,${thumbnails[index].toString('base64')}`,
    }));
  }

  /**
   * Merges the session's files, in order, into one PDF for the chosen paper, and
   * stores it as the session's document. Returns the document id to print.
   */
  async build(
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
      `SELECT id, position, original_filename, file_type, file_size_bytes, page_count, s3_key
         FROM session_source_files WHERE session_id = $1 ORDER BY position`,
      [sessionId]
    );
    if (rows.rows.length === 0) {
      throw new AppError('Add at least one file before printing', 400, 'NO_SOURCE_FILES');
    }

    const totalPages = rows.rows.reduce((sum, r) => sum + r.page_count, 0);
    if (totalPages > MAX_PAGES_PER_PRINT) {
      throw new AppError(
        `Your files have ${totalPages} pages. The limit is ${MAX_PAGES_PER_PRINT} pages per print.`,
        400,
        'TOO_MANY_PAGES'
      );
    }

    const inputs: SourceInput[] = [];
    for (const row of rows.rows) {
      inputs.push({
        id: row.id,
        filename: row.original_filename,
        mimeType: row.file_type,
        buffer: await storageService.getFile(row.s3_key),
      });
    }

    let merged: { buffer: Buffer; pageCount: number };
    try {
      merged = await mergeSources(inputs, paper);
    } catch (error) {
      if (error instanceof SourceFileError) {
        throw new AppError(error.message, 422, error.code);
      }
      throw error;
    }

    const s3Key = storageService.generateFileKey(sessionId, BUNDLE_FILENAME);
    await storageService.uploadFile(s3Key, merged.buffer, 'application/pdf');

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
    await this.database.query(
      `INSERT INTO documents
         (id, session_id, original_filename, file_type, mime_type, file_size, file_size_bytes,
          s3_key, storage_path, page_count, processed, uploaded_at)
       VALUES ($1, $2, $3, 'application/pdf', 'application/pdf', $4, $4, $5, $5, $6, true, CURRENT_TIMESTAMP)`,
      [documentId, sessionId, BUNDLE_FILENAME, merged.buffer.length, s3Key, merged.pageCount]
    );

    logger.info('Merged print document built', {
      sessionId,
      documentId,
      files: rows.rows.length,
      pageCount: merged.pageCount,
      paper,
    });

    return { documentId, pageCount: merged.pageCount };
  }
}

export const sourceBundleService = new SourceBundleService();
