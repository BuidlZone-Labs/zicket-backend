import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app';
import EventTicket from '../src/models/event-ticket';

jest.mock('../src/middlewares/auth', () => ({
  authGuard: (req: any, res: any, next: any) => {
    const userId = req.headers['x-test-user'];
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { _id: userId };
    return next();
  },
  authGuardIdentity: (_req: any, _res: any, next: any) => next(),
  adminGuard: (_req: any, _res: any, next: any) => next(),
}));

jest.mock('../src/models/event-ticket', () => ({
  __esModule: true,
  default: { findById: jest.fn() },
}));

const mockFindById = EventTicket.findById as jest.Mock;
const ORGANIZER = new mongoose.Types.ObjectId().toString();
const EVENT_ID = new mongoose.Types.ObjectId().toString();
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();

function makeEvent(overrides: Record<string, any> = {}) {
  return {
    _id: EVENT_ID,
    organizedBy: ORGANIZER,
    eventStatus: 'upcoming',
    eventDate: new Date(Date.now() + 7 * 86_400_000),
    organizerWithdrawn: false,
    postponementStatus: 'none',
    refundChoiceDeadlineLedger: null,
    refundChoiceDeadlineAt: null,
    rescheduledStartsAt: null,
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const url = `/api/v1/organizer/events/${EVENT_ID}/postponement`;

describe('POST /api/v1/organizer/events/:eventId/postponement', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rejects unauthorized attempts', async () => {
    const res = await request(app).post(url).send({ action: 'initiate' });
    expect(res.status).toBe(401);
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('initiates, extends, then finalizes a postponement', async () => {
    const event = makeEvent();
    mockFindById.mockResolvedValue(event);

    let res = await request(app)
      .post(url)
      .set('x-test-user', ORGANIZER)
      .send({ action: 'initiate', refundWindowHours: 72 });
    expect(res.status).toBe(200);
    expect(res.body.data.eventId).toBe(EVENT_ID);
    expect(res.body.data.postponement.status).toBe('open');
    expect(res.body.data.postponement.refundChoiceDeadlineLedger).toBeGreaterThan(0);
    const firstDeadline = event.refundChoiceDeadlineLedger;

    res = await request(app)
      .post(url)
      .set('x-test-user', ORGANIZER)
      .send({ action: 'initiate', refundWindowHours: 72 });
    expect(res.status).toBe(409);

    res = await request(app)
      .post(url)
      .set('x-test-user', ORGANIZER)
      .send({ action: 'extend_window', refundWindowHours: 24 });
    expect(res.status).toBe(200);
    expect(event.refundChoiceDeadlineLedger).toBeGreaterThan(firstDeadline);

    res = await request(app)
      .post(url)
      .set('x-test-user', ORGANIZER)
      .send({ action: 'finalize', rescheduledStartsAt: FUTURE });
    expect(res.status).toBe(200);
    expect(res.body.data.postponement.status).toBe('finalized');
    expect(new Date(res.body.data.postponement.rescheduledStartsAt).toISOString()).toBe(FUTURE);
    expect(event.eventDate.toISOString()).toBe(FUTURE);
    expect(event.save).toHaveBeenCalledTimes(3);
  });

  it('validates action, window hours, and rescheduled date', async () => {
    mockFindById.mockResolvedValue(makeEvent());
    for (const body of [
      { action: 'nope' },
      { action: 'initiate', refundWindowHours: 0 },
      { action: 'initiate', refundWindowHours: 721 },
      { action: 'initiate', rescheduledStartsAt: 'not-a-date' },
      { action: 'finalize', rescheduledStartsAt: new Date(Date.now() - 1000).toISOString() },
    ]) {
      const res = await request(app).post(url).set('x-test-user', ORGANIZER).send(body);
      expect(res.status).toBe(400);
    }
  });

  it('rejects non-organizers and cancelled/settled events with 403/409', async () => {
    mockFindById.mockResolvedValue(makeEvent());
    let res = await request(app)
      .post(url)
      .set('x-test-user', new mongoose.Types.ObjectId().toString())
      .send({ action: 'initiate' });
    expect(res.status).toBe(403);

    mockFindById.mockResolvedValue(makeEvent({ eventStatus: 'cancelled' }));
    res = await request(app).post(url).set('x-test-user', ORGANIZER).send({ action: 'initiate' });
    expect(res.status).toBe(409);

    mockFindById.mockResolvedValue(makeEvent({ organizerWithdrawn: true }));
    res = await request(app).post(url).set('x-test-user', ORGANIZER).send({ action: 'initiate' });
    expect(res.status).toBe(409);
  });

  it('returns 404 for a missing event and 400 for a bad id', async () => {
    mockFindById.mockResolvedValue(null);
    let res = await request(app).post(url).set('x-test-user', ORGANIZER).send({ action: 'initiate' });
    expect(res.status).toBe(404);
    res = await request(app)
      .post('/api/v1/organizer/events/not-an-id/postponement')
      .set('x-test-user', ORGANIZER)
      .send({ action: 'initiate' });
    expect(res.status).toBe(400);
  });
});
