import { SubscriptionService, subscriptionService } from './subscriptionService';
import { SourceBundleService, BUNDLE_FILENAME } from './sourceBundleService';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { Database, db } from '../config/database';
import { AppError } from '../utils/errors';
import {
  PrintJob,
  PaperSize,
  PrintSettings,
  CreatePrintJobParams,
  UpdatePrintJobSettingsParams,
  PricingResult,
} from '../types/printJob';
import { pricingService } from './pricingService';
import { requestedPaperTypeCode } from './paperTypes';
import { kioskOfferService } from './kioskOfferService';
import logger from '../utils/logger';

interface PrintJobRow {
  id: string;
  session_id: string;
  document_id: string;
  kiosk_id: string;
  color_mode: PrintJob['colorMode'];
  page_range: PrintJob['pageRange'];
  custom_range: string | null;
  copies: number;
  orientation: PrintJob['orientation'];
  paper_size: PrintJob['paperSize'];
  paper_type_code: string | null;
  print_sides: PrintJob['printSides'];
  base_price_per_page: string;
  total_pages: number;
  total_amount: string;
  status: PrintJob['status'];
  error_message: string | null;
  retry_count: number | null;
  created_at: Date;
  queued_at: Date | null;
  started_printing_at: Date | null;
  completed_at: Date | null;
  printed_pages: number | null;
  print_duration_seconds: number | null;
  payment_status?: string;
}

interface PrintJobWithPageCountRow extends PrintJobRow {
  page_count: number;
  session_status: string;
  session_expires_at: Date;
}

interface SessionStatusRow {
  status: string;
  expires_at: Date;
}

interface DocumentProcessingRow {
  page_count: number | null;
  processed: boolean;
  original_filename: string;
}

interface PaperTypeRow {
  code: string;
  paper_size: PaperSize;
  active: boolean;
}

export class PrintJobService {
  private sources: SourceBundleService;

  constructor(
    private database: Database = db,
    private subscriptions: Pick<SubscriptionService, 'isKioskLocked'> = subscriptionService
  ) {
    this.sources = new SourceBundleService(database);
  }

  /**
   * Resolve the paper a job asks for to a catalogue row that is offered now.
   * A paper type code wins; a bare size maps to that size's plain type. If both
   * are given they must agree. Inactive types (e.g. retired Letter) are refused.
   */
  async resolvePaperType(
    client: Pick<PoolClient, 'query'>,
    settings: Pick<PrintSettings, 'paperType' | 'paperSize'>
  ): Promise<{ code: string; paperSize: PaperSize }> {
    const code = requestedPaperTypeCode(settings);

    const result = await client.query<PaperTypeRow>(
      `SELECT code, paper_size, active FROM paper_types WHERE code = $1`,
      [code]
    );
    const row = result.rows[0];

    if (!row || !row.active) {
      throw new AppError(`Paper type ${code} is not available`, 400, 'PAPER_TYPE_NOT_AVAILABLE');
    }

    if (settings.paperSize !== undefined && settings.paperSize !== row.paper_size) {
      throw new AppError(
        'Paper size does not match the selected paper type',
        400,
        'PAPER_TYPE_MISMATCH'
      );
    }

    return { code: row.code, paperSize: row.paper_size };
  }

  /**
   * The document to print. A session with several source files prints the merged PDF
   * built for its paper; otherwise the document the client named is used.
   */
  private async resolveDocumentId(params: CreatePrintJobParams): Promise<string> {
    if (!(await this.sources.hasSources(params.sessionId))) return params.documentId;
    const paper = await this.resolvePaperType(
      this.database as unknown as Pick<PoolClient, 'query'>,
      params.settings
    );
    const built = await this.sources.prepare(params.sessionId, paper.paperSize);
    return built.documentId;
  }

  /**
   * Create a new print job
   */
  async createPrintJob(params: CreatePrintJobParams): Promise<{
    job: PrintJob;
    pricing: PricingResult;
  }> {
    if (await this.subscriptions.isKioskLocked(params.kioskId)) {
      throw new AppError(
        'Printing is paused until the monthly software payment is made',
        402,
        'SUBSCRIPTION_LOCKED'
      );
    }

    // The session already has a job: an earlier attempt whose response the app lost. Update
    // that job with these settings rather than refusing, so a retry gets the current price.
    // updateSettings still refuses once the job is paid or an order is open.
    const existing = await this.database.query<{ id: string }>(
      `SELECT id FROM print_jobs WHERE session_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [params.sessionId]
    );
    if (existing.rows.length > 0) {
      return this.updateSettings({ jobId: existing.rows[0].id, settings: params.settings });
    }

    // A multi-file session prints one merged PDF, built here for the chosen paper.
    const documentId = await this.resolveDocumentId(params);

    const client = await this.database.getClient();

    try {
      await client.query('BEGIN');

      // 1. Verify session exists and is active
      const sessionResult = await client.query<SessionStatusRow>(
        `SELECT id, status, expires_at FROM print_sessions WHERE id = $1`,
        [params.sessionId]
      );

      if (sessionResult.rows.length === 0) {
        throw new AppError('Session not found', 404);
      }

      const session = sessionResult.rows[0];

      if (['complete', 'error', 'expired'].includes(session.status)) {
        throw new AppError(
          `Cannot create print job for session with status: ${session.status}`,
          400
        );
      }

      if (new Date(session.expires_at) < new Date()) {
        throw new AppError('Session has expired', 400);
      }

      // 2. Verify document exists and is processed
      const documentResult = await client.query<DocumentProcessingRow>(
        `SELECT id, page_count, processed, original_filename FROM documents WHERE id = $1`,
        [documentId]
      );

      if (documentResult.rows.length === 0) {
        throw new AppError('Document not found', 404);
      }

      const document = documentResult.rows[0];

      // A merged bundle is priced from its page count while it is still being built; payment waits for the build.
      const merging = document.original_filename === BUNDLE_FILENAME;
      if ((!merging && !document.processed) || document.page_count === null) {
        throw new AppError(
          'Document is still processing. Please try again once processing is complete.',
          400
        );
      }

      // 3. Check if print job already exists for this session
      const existingJobResult = await client.query<{ id: string }>(
        `SELECT id FROM print_jobs WHERE session_id = $1`,
        [params.sessionId]
      );

      if (existingJobResult.rows.length > 0) {
        throw new AppError(
          'Print job already created for this session. Use update endpoint to modify settings.',
          400
        );
      }

      // 4. Calculate pricing
      const pricing = await pricingService.calculatePrice(
        params.settings,
        document.page_count,
        params.kioskId
      );

      // 5. Resolve the paper type to an offered catalogue row
      const paper = await this.resolvePaperType(client, params.settings);
      await kioskOfferService.assertProducible(client, params.kioskId, {
        ...params.settings,
        paperType: paper.code,
      });

      // 6. Create print job
      const jobId = randomUUID();
      const insertResult = await client.query<PrintJobRow>(
        `INSERT INTO print_jobs (
          id,
          session_id,
          document_id,
          kiosk_id,
          color_mode,
          page_range,
          custom_range,
          copies,
          orientation,
          paper_size,
          paper_type_code,
          print_sides,
          base_price_per_page,
          total_pages,
          total_amount,
          status,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW())
        RETURNING *`,
        [
          jobId,
          params.sessionId,
          documentId,
          params.kioskId,
          params.settings.colorMode,
          params.settings.pageRange,
          params.settings.customRange || null,
          params.settings.copies,
          params.settings.orientation,
          paper.paperSize,
          paper.code,
          params.settings.printSides,
          pricing.pricePerPage,
          pricing.totalPages,
          pricing.totalAmount,
          'pending',
        ]
      );

      await client.query('COMMIT');

      const job = this.mapRowToPrintJob(insertResult.rows[0]);

      logger.info('Print job created', {
        jobId: job.id,
        sessionId: params.sessionId,
        totalAmount: pricing.totalAmount,
      });

      return { job, pricing };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error('Error creating print job', { error, params });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get print job by ID
   */
  async getPrintJob(jobId: string): Promise<PrintJob | null> {
    const result = await this.database.query<PrintJobRow>(
      `SELECT * FROM print_jobs WHERE id = $1`,
      [jobId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return this.mapRowToPrintJob(result.rows[0]);
  }

  /**
   * Get all print jobs for a session
   */
  async getSessionJobs(sessionId: string): Promise<PrintJob[]> {
    const result = await this.database.query<PrintJobRow>(
      `SELECT pj.*
       FROM print_jobs pj
       JOIN print_sessions ps ON pj.session_id = ps.id
       WHERE ps.session_id = $1
       ORDER BY pj.created_at DESC`,
      [sessionId]
    );

    return result.rows.map((row) => this.mapRowToPrintJob(row));
  }

  /**
   * Update print job settings and recalculate pricing
   */
  async updateSettings(params: UpdatePrintJobSettingsParams): Promise<{
    job: PrintJob;
    pricing: PricingResult;
  }> {
    const client = await this.database.getClient();

    try {
      await client.query('BEGIN');

      // 1. Get existing job. The row lock serialises this with
      //    createPaymentOrder, which reads total_amount under the same lock.
      const jobResult = await client.query<PrintJobWithPageCountRow>(
        `SELECT pj.*, d.page_count,
                ps.status AS session_status, ps.expires_at AS session_expires_at
         FROM print_jobs pj
         JOIN documents d ON pj.document_id = d.id
         JOIN print_sessions ps ON ps.id = pj.session_id
         WHERE pj.id = $1
         FOR UPDATE OF pj`,
        [params.jobId]
      );

      if (jobResult.rows.length === 0) {
        throw new AppError('Print job not found', 404);
      }

      const existingJob = jobResult.rows[0];

      // Same window as creating the job: the expiry sweep is about to delete
      // the upload, so a price quoted now could never be printed.
      if (
        ['complete', 'error', 'expired'].includes(existingJob.session_status) ||
        new Date(existingJob.session_expires_at) < new Date()
      ) {
        throw new AppError('Session has expired', 410, 'SESSION_EXPIRED');
      }

      // 2. Check if job can be updated (must be in pending status)
      if (existingJob.status !== 'pending') {
        throw new AppError(
          `Cannot update print job with status: ${existingJob.status}. Only pending jobs can be updated.`,
          400
        );
      }

      // 3. Settings are frozen once a payment order exists. The order's amount
      //    is fixed at Razorpay, so changing settings after it would let a
      //    customer pay the old (smaller) price for the new job. Only a failed
      //    order releases the lock; a new order is then priced afresh.
      if (existingJob.payment_status === 'paid') {
        throw new AppError(
          'Print job is already paid; settings are locked',
          409,
          'JOB_SETTINGS_LOCKED'
        );
      }

      const openOrder = await client.query<{ found: number }>(
        `SELECT 1 AS found FROM payment_orders WHERE job_id = $1 AND status <> 'failed' LIMIT 1`,
        [params.jobId]
      );

      if (openOrder.rows.length > 0) {
        throw new AppError(
          'A payment order already exists for this job; settings are locked',
          409,
          'JOB_SETTINGS_LOCKED'
        );
      }

      // 4. Merge settings
      const currentSettings: PrintSettings = {
        colorMode: existingJob.color_mode,
        copies: existingJob.copies,
        pageRange: existingJob.page_range,
        customRange: existingJob.custom_range ?? undefined,
        printSides: existingJob.print_sides,
        paperType: existingJob.paper_type_code ?? undefined,
        paperSize: existingJob.paper_size,
        orientation: existingJob.orientation,
      };

      // Naming one paper field replaces the other, so an old size is never
      // combined with a new type (or the reverse) and rejected as a mismatch.
      if (params.settings.paperType !== undefined && params.settings.paperSize === undefined) {
        delete currentSettings.paperSize;
      }
      if (params.settings.paperSize !== undefined && params.settings.paperType === undefined) {
        delete currentSettings.paperType;
      }

      const newSettings: PrintSettings = {
        ...currentSettings,
        ...params.settings,
      };

      const paper = await this.resolvePaperType(client, newSettings);
      newSettings.paperType = paper.code;
      newSettings.paperSize = paper.paperSize;
      await kioskOfferService.assertProducible(client, existingJob.kiosk_id, newSettings);

      // 5. Recalculate pricing
      const pricing = await pricingService.calculatePrice(
        newSettings,
        existingJob.page_count,
        existingJob.kiosk_id
      );

      // 6. Update job
      const updateResult = await client.query<PrintJobRow>(
        `UPDATE print_jobs SET
          color_mode = $1,
          page_range = $2,
          custom_range = $3,
          copies = $4,
          orientation = $5,
          paper_size = $6,
          print_sides = $7,
          base_price_per_page = $8,
          total_pages = $9,
          total_amount = $10,
          paper_type_code = $12
         WHERE id = $11
         RETURNING *`,
        [
          newSettings.colorMode,
          newSettings.pageRange,
          newSettings.customRange || null,
          newSettings.copies,
          newSettings.orientation,
          newSettings.paperSize,
          newSettings.printSides,
          pricing.pricePerPage,
          pricing.totalPages,
          pricing.totalAmount,
          params.jobId,
          paper.code,
        ]
      );

      await client.query('COMMIT');

      const job = this.mapRowToPrintJob(updateResult.rows[0]);

      logger.info('Print job settings updated', {
        jobId: params.jobId,
        updates: params.settings,
        newTotalAmount: pricing.totalAmount,
      });

      return { job, pricing };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error('Error updating print job settings', { error, params });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update print job status
   */
  async updateStatus(jobId: string, status: string, errorMessage?: string): Promise<PrintJob> {
    const updates: string[] = ['status = $1'];
    const values: any[] = [status];
    let paramIndex = 2;

    // Add timestamp based on status
    if (status === 'queued') {
      updates.push(`queued_at = NOW()`);
    } else if (status === 'printing') {
      updates.push(`started_printing_at = NOW()`);
    } else if (status === 'completed' || status === 'failed') {
      updates.push(`completed_at = NOW()`);
    }

    // Add error message if provided
    if (errorMessage) {
      updates.push(`error_message = $${paramIndex}`);
      values.push(errorMessage);
      paramIndex++;
    }

    const query = `
      UPDATE print_jobs SET ${updates.join(', ')}
      WHERE id = $${paramIndex}
      RETURNING *
    `;
    values.push(jobId);

    const result = await this.database.query<PrintJobRow>(query, values);

    if (result.rows.length === 0) {
      throw new AppError('Print job not found', 404);
    }

    logger.info('Print job status updated', {
      jobId,
      status,
      errorMessage,
    });

    return this.mapRowToPrintJob(result.rows[0]);
  }

  /**
   * Map database row to PrintJob object
   */
  private mapRowToPrintJob(row: PrintJobRow): PrintJob {
    return {
      id: row.id,
      sessionId: row.session_id,
      documentId: row.document_id,
      kioskId: row.kiosk_id,
      colorMode: row.color_mode,
      pageRange: row.page_range,
      customRange: row.custom_range ?? undefined,
      copies: row.copies,
      orientation: row.orientation,
      paperSize: row.paper_size,
      paperType: row.paper_type_code ?? undefined,
      printSides: row.print_sides,
      basePricePerPage: parseFloat(row.base_price_per_page),
      totalPages: row.total_pages,
      totalAmount: parseFloat(row.total_amount),
      status: row.status,
      errorMessage: row.error_message ?? undefined,
      retryCount: row.retry_count || 0,
      createdAt: row.created_at,
      queuedAt: row.queued_at ?? undefined,
      startedPrintingAt: row.started_printing_at ?? undefined,
      completedAt: row.completed_at ?? undefined,
      printedPages: row.printed_pages || 0,
      printDurationSeconds: row.print_duration_seconds ?? undefined,
    };
  }
}
