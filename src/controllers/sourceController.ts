import { Request, Response } from 'express';
import { AppError } from '../middleware/errorHandler';
import { sessionService } from '../services/sessionService';
import { sourceBundleService } from '../services/sourceBundleService';

/** Resolves the public session id in the URL to the session, refusing expired ones. */
async function activeSession(publicSessionId: string) {
  const session = await sessionService.getSession(publicSessionId);
  if (!session) throw new AppError('Session not found', 404);
  if (sessionService.isSessionExpired(session)) throw new AppError('Session has expired', 410);
  return session;
}

export class SourceController {
  /** POST /sessions/:sessionId/sources — adds files, reporting each one's result by name. */
  async upload(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) throw new AppError('No files uploaded', 400);

    const results = await sourceBundleService.add(session.id, files);
    const accepted = results.filter((r) => r.ok).length;

    res.status(201).json({
      status: 'success',
      message: `${accepted} of ${results.length} file(s) added`,
      data: {
        results: results.map((r) => ({
          filename: r.filename,
          ok: r.ok,
          file: r.file
            ? {
                id: r.file.id,
                position: r.file.position,
                fileType: r.file.fileType,
                sizeBytes: r.file.sizeBytes,
                pageCount: r.file.pageCount,
              }
            : undefined,
          error: r.error,
        })),
        files: (await sourceBundleService.list(session.id)).map(toDto),
      },
    });
  }

  /** GET /sessions/:sessionId/sources — the files in print order. */
  async list(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    const files = await sourceBundleService.list(session.id);
    res.json({ status: 'success', data: { files: files.map(toDto) } });
  }

  /** GET /sessions/:sessionId/sources/preview — the merged PDF as page thumbnails. */
  async preview(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    // ?thumbnails=0 returns only the page list, so the screen can show it at once.
    const withThumbnails = req.query.thumbnails !== '0';
    const pages = await sourceBundleService.preview(session.id, withThumbnails);
    res.json({ status: 'success', data: { pageCount: pages.length, pages } });
  }

  /** PUT /sessions/:sessionId/sources/order — body { sourceIds: string[] }. */
  async reorder(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    const ids: unknown = (req.body as { sourceIds?: unknown } | undefined)?.sourceIds;
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) {
      throw new AppError('sourceIds must be a list of file ids', 400, 'INVALID_ORDER');
    }
    const files = await sourceBundleService.reorder(session.id, ids);
    res.json({ status: 'success', data: { files: files.map(toDto) } });
  }

  /** GET /sessions/:sessionId/sources/thumbnails — the first page of each file, in print order. */
  async thumbnails(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    const files = await sourceBundleService.fileThumbnails(session.id);
    res.json({ status: 'success', data: { files } });
  }

  /**
   * PUT /sessions/:sessionId/sources/layout
   * body { layout: 'standard' } or { layout: 'id_card', frontId, backId }
   */
  async setLayout(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    const body = (req.body ?? {}) as {
      layout?: unknown;
      frontId?: unknown;
      backId?: unknown;
    };

    let layout: Parameters<typeof sourceBundleService.setLayout>[1];
    if (body.layout === 'standard') {
      layout = { kind: 'standard' };
    } else if (
      body.layout === 'id_card' &&
      typeof body.frontId === 'string' &&
      typeof body.backId === 'string'
    ) {
      layout = { kind: 'id_card', frontId: body.frontId, backId: body.backId };
    } else {
      throw new AppError(
        "layout must be 'standard', or 'id_card' with frontId and backId",
        400,
        'INVALID_LAYOUT'
      );
    }

    const files = await sourceBundleService.setLayout(session.id, layout);
    res.json({ status: 'success', data: { files: files.map(toDto) } });
  }

  /** DELETE /sessions/:sessionId/sources/:sourceId */
  async remove(req: Request, res: Response): Promise<void> {
    const session = await activeSession(req.params.sessionId);
    const files = await sourceBundleService.remove(session.id, req.params.sourceId);
    res.json({ status: 'success', data: { files: files.map(toDto) } });
  }
}

function toDto(f: {
  id: string;
  position: number;
  filename: string;
  fileType: string;
  sizeBytes: number;
  pageCount: number;
  idCardSide: string | null;
}) {
  return {
    id: f.id,
    position: f.position,
    filename: f.filename,
    fileType: f.fileType,
    sizeBytes: f.sizeBytes,
    pageCount: f.pageCount,
    idCardSide: f.idCardSide,
  };
}

export const sourceController = new SourceController();
