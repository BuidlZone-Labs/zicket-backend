import { RequestHandler, Router } from 'express';
import { authGuard } from '../middlewares/auth';
import { OrganizerFinanceService } from '../services/organizer-finance.service';
import { UserAuthenticatedReq } from '../utils/types';

const organizerFinanceRoutes = Router();

const getEventFinance: RequestHandler = async (
  req: UserAuthenticatedReq,
  res,
  next,
) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const eventId = Array.isArray(req.params.eventId)
      ? req.params.eventId[0]
      : req.params.eventId;
    const data = await OrganizerFinanceService.getEventFinance(
      eventId,
      userId,
    );
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

const recordSettlement: RequestHandler = async (
  req: UserAuthenticatedReq,
  res,
  next,
) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const eventId = Array.isArray(req.params.eventId)
      ? req.params.eventId[0]
      : req.params.eventId;
    const result = await OrganizerFinanceService.recordSettlement(
      eventId,
      userId,
      req.body,
    );
    res.status(200).json({
      success: true,
      deduplicated: result.deduplicated,
      data: { settlement: result.settlement },
    });
  } catch (error) {
    next(error);
  }
};

organizerFinanceRoutes.get('/:eventId/finance', authGuard, getEventFinance);
organizerFinanceRoutes.post('/:eventId/finance', authGuard, recordSettlement);

export default organizerFinanceRoutes;
