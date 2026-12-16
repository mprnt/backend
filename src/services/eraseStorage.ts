import logger from '../utils/logger';
import { storageService } from './storageService';

/** Storage deletes run this many at a time. */
const STORAGE_CONCURRENCY = 10;

/**
 * Removes stored files: the object and, as the processor writes one for images,
 * its thumbnail. S3 treats a delete of a missing key as success, so the thumbnail
 * attempt is harmless for non-images. Runs after the database commit, since a
 * rollback cannot undo a file delete.
 */
export async function deleteStoredFiles(
  keys: string[]
): Promise<{ removed: number; failed: number }> {
  let removed = 0;
  let failed = 0;

  for (let i = 0; i < keys.length; i += STORAGE_CONCURRENCY) {
    const batch = keys.slice(i, i + STORAGE_CONCURRENCY);
    const outcomes = await Promise.allSettled(
      batch.map(async (key) => {
        await storageService.deleteFile(key);
        await storageService.deleteFile(`${key}-thumb.jpg`).catch(() => undefined);
      })
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') removed += 1;
      else {
        failed += 1;
        const reason: unknown = outcome.reason;
        logger.warn('Stored file not removed during erase', {
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    }
  }

  return { removed, failed };
}
