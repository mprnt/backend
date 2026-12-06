import { Router } from 'express';
import { sourceController } from '../controllers/sourceController';
import { uploadSources } from '../middleware/uploadSources';
import { asyncHandler } from '../utils/asyncHandler';
import { sessionTokenForSession } from '../middleware/sessionAuth';

const router = Router();

// Multi-file print. Each route needs the session's token, checked before any upload is read.
router.post(
  '/:sessionId/sources',
  sessionTokenForSession,
  uploadSources,
  asyncHandler(sourceController.upload.bind(sourceController))
);
router.get(
  '/:sessionId/sources',
  sessionTokenForSession,
  asyncHandler(sourceController.list.bind(sourceController))
);
router.get(
  '/:sessionId/sources/preview',
  sessionTokenForSession,
  asyncHandler(sourceController.preview.bind(sourceController))
);
router.put(
  '/:sessionId/sources/order',
  sessionTokenForSession,
  asyncHandler(sourceController.reorder.bind(sourceController))
);
router.get(
  '/:sessionId/sources/thumbnails',
  sessionTokenForSession,
  asyncHandler(sourceController.thumbnails.bind(sourceController))
);
router.put(
  '/:sessionId/sources/layout',
  sessionTokenForSession,
  asyncHandler(sourceController.setLayout.bind(sourceController))
);
router.delete(
  '/:sessionId/sources/:sourceId',
  sessionTokenForSession,
  asyncHandler(sourceController.remove.bind(sourceController))
);

export default router;
