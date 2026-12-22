import mongoose from 'mongoose';
import EventTicket from '../models/event-ticket';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../errors/AppError';

export type PostponementAction = 'initiate' | 'extend_window' | 'finalize';
export type PostponementStatus = 'none' | 'open' | 'finalized';

export interface PostponementInput {
  action?: unknown;
  refundWindowHours?: unknown;
  rescheduledStartsAt?: unknown;
}

export interface PostponementResult {
  eventId: string;
  postponement: {
    status: PostponementStatus;
    refundChoiceDeadlineLedger: number | null;
    refundChoiceDeadlineAt: Date | null;
    rescheduledStartsAt: Date | null;
    eventStatus: string;
    eventDate: Date;
  };
}

/** Stellar closes a ledger roughly every five seconds. */
export const LEDGERS_PER_HOUR = 720;
const DEFAULT_REFUND_WINDOW_HOURS = 72;

function parseAction(value: unknown): PostponementAction {
  if (
    value !== 'initiate' &&
    value !== 'extend_window' &&
    value !== 'finalize'
  ) {
    throw new ValidationError(
      "action must be one of 'initiate', 'extend_window', 'finalize'",
    );
  }
  return value;
}

function parseRefundWindowHours(value: unknown): number {
  if (value === undefined) return DEFAULT_REFUND_WINDOW_HOURS;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 1 ||
    value > 720
  ) {
    throw new ValidationError(
      'refundWindowHours must be between 1 and 720 hours',
    );
  }
  return value;
}

function parseRescheduledStartsAt(
  value: unknown,
  now: Date,
  required: boolean,
): Date | undefined {
  if (value === undefined) {
    if (required) {
      throw new ValidationError(
        'rescheduledStartsAt is required to finalize a postponement',
      );
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ValidationError(
      'rescheduledStartsAt must be a valid future ISO date string',
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed <= now) {
    throw new ValidationError(
      'rescheduledStartsAt must be a valid future ISO date string',
    );
  }
  return parsed;
}

/**
 * Estimated ledger sequence for a wall-clock instant, using the
 * five-second ledger cadence already used elsewhere in this codebase.
 * The matching deadline timestamp is stored alongside it so the refund
 * window remains readable without a live Soroban RPC lookup.
 */
export function ledgerAt(date: Date): number {
  return Math.floor(date.getTime() / 5_000);
}

export class EventPostponementService {
  static async managePostponement(
    eventId: string,
    organizerId: string,
    input: PostponementInput,
    now: Date = new Date(),
  ): Promise<PostponementResult> {
    if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
      throw new ValidationError('Invalid event ID');
    }
    const action = parseAction(input?.action);
    const refundWindowHours =
      action === 'finalize'
        ? undefined
        : parseRefundWindowHours(input?.refundWindowHours);
    const rescheduledStartsAt = parseRescheduledStartsAt(
      input?.rescheduledStartsAt,
      now,
      action === 'finalize',
    );

    const event: any = await EventTicket.findById(eventId);
    if (!event) throw new NotFoundError('Event not found');
    if (event.organizedBy?.toString() !== organizerId.toString()) {
      throw new ForbiddenError(
        'Only the event organizer can manage postponement',
      );
    }
    if (
      event.eventStatus === 'cancelled' ||
      event.eventStatus === 'completed' ||
      event.organizerWithdrawn
    ) {
      throw new ConflictError(
        'Cannot postpone a cancelled or already settled event',
      );
    }

    const status: PostponementStatus = event.postponementStatus ?? 'none';

    if (action === 'initiate') {
      if (status === 'open') {
        throw new ConflictError(
          'Refund window is already open; use extend_window',
        );
      }
      if (status === 'finalized') {
        throw new ConflictError('Postponement is already finalized');
      }
      const deadline = new Date(
        now.getTime() + refundWindowHours! * 3_600_000,
      );
      event.postponementStatus = 'open';
      event.refundChoiceDeadlineAt = deadline;
      event.refundChoiceDeadlineLedger = ledgerAt(deadline);
      if (rescheduledStartsAt) event.rescheduledStartsAt = rescheduledStartsAt;
    } else if (action === 'extend_window') {
      if (status !== 'open') {
        throw new ConflictError(
          'No open refund window to extend; use initiate first',
        );
      }
      const currentDeadline =
        event.refundChoiceDeadlineAt instanceof Date
          ? event.refundChoiceDeadlineAt
          : now;
      const base = currentDeadline > now ? currentDeadline : now;
      const deadline = new Date(
        base.getTime() + refundWindowHours! * 3_600_000,
      );
      event.refundChoiceDeadlineAt = deadline;
      event.refundChoiceDeadlineLedger = ledgerAt(deadline);
      if (rescheduledStartsAt) event.rescheduledStartsAt = rescheduledStartsAt;
    } else {
      if (status !== 'open') {
        throw new ConflictError(
          'Postponement must be initiated before it can be finalized',
        );
      }
      event.postponementStatus = 'finalized';
      event.rescheduledStartsAt = rescheduledStartsAt;
      event.eventDate = rescheduledStartsAt;
      event.eventStatus = 'upcoming';
    }

    await event.save();

    return {
      eventId: event._id.toString(),
      postponement: {
        status: event.postponementStatus,
        refundChoiceDeadlineLedger: event.refundChoiceDeadlineLedger ?? null,
        refundChoiceDeadlineAt: event.refundChoiceDeadlineAt ?? null,
        rescheduledStartsAt: event.rescheduledStartsAt ?? null,
        eventStatus: event.eventStatus,
        eventDate: event.eventDate,
      },
    };
  }
}

export default EventPostponementService;
