import { Router, RequestHandler } from 'express';
import { authGuard } from '../middlewares/auth';
import { EventPostponementService } from '../services/event-postponement.service';
import { UserAuthenticatedReq } from '../utils/types';
import { AppError } from '../errors/AppError';
import logger from '../utils/logger';

const router = Router();

/**
 * POST /api/v1/organizer/events/:eventId/postponement
 * Body: { action, refundWindowHours?, rescheduledStartsAt? }
 */
export const manageEventPostponement: RequestHandler = async (
  req: UserAuthenticatedReq,
  res,
  next,
) => {
  try {
    const userId = req.user?._id || (req.user as { id?: string })?.id;
    if (!userId) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'User authentication required',
      });
    }
    const rawEventId = req.params.eventId;
    const eventId = Array.isArray(rawEventId) ? rawEventId[0] : rawEventId;
    const data = await EventPostponementService.managePostponement(
      eventId,
      userId.toString(),
      req.body ?? {},
    );
    return res.status(200).json({ success: true, data });
  } catch (error) {
    if (error instanceof AppError && error.isOperational) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message,
      });
    }
    logger.error('Error managing event postponement:', error);
    return next(error);
  }
};

router.post('/events/:eventId/postponement', authGuard, manageEventPostponement);

export default router;
