import multer from 'multer';
import { NextFunction, Request, Response } from 'express';
import { AppError } from './errorHandler';
import { MAX_FILE_BYTES, MAX_FILES_PER_SESSION } from '../config/printLimits';

const uploadMany = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES_PER_SESSION },
}).array('documents', MAX_FILES_PER_SESSION);

/**
 * Reads several files from one multipart request. Types are checked per file by
 * the source service, so one bad file does not refuse the whole request.
 */
export function uploadSources(req: Request, res: Response, next: NextFunction): void {
  uploadMany(req, res, (err?: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(
          new AppError(
            `One of the files is larger than 25 MB. Remove it and upload again.`,
            413,
            'FILE_TOO_LARGE'
          )
        );
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return next(
          new AppError(
            `You can print up to ${MAX_FILES_PER_SESSION} files at a time. Remove a file to add another.`,
            400,
            'TOO_MANY_FILES'
          )
        );
      }
      return next(new AppError('The upload was refused', 400, 'UPLOAD_REFUSED'));
    }
    return next(err);
  });
}
