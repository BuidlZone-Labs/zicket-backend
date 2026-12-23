import mongoose from 'mongoose';
import { z } from 'zod';
import EventTicket, { IEventTicket } from '../models/event-ticket';
import SettlementReceipt, {
  ISettlementReceipt,
  SettlementMethod,
} from '../models/settlement-receipt';
import TicketOrder from '../models/ticket-order';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../errors/AppError';
import {
  getPaymentsContractProvider,
  IPaymentsContractProvider,
} from '../provider/payments-contract.provider';
import {
  BlockchainProvider,
  SorobanTransactionStatusResult,
} from '../provider/blockchain.provider';
import { assertValidSorobanSymbol } from '../utils/soroban-symbol';

const settlementInputSchema = z.object({
  txHash: z.string().trim().min(1),
  method: z.enum(['withdraw_revenue', 'withdraw_all_tokens']),
  destination: z.string().trim().min(1),
});

export type RecordSettlementInput = z.infer<typeof settlementInputSchema>;

interface SorobanTransactionVerifier {
  fetchSorobanTransactionStatus(
    txHash: string,
  ): Promise<SorobanTransactionStatusResult>;
}

interface SettlementReceiptResponse {
  txHash: string;
  method: SettlementMethod;
  destination: string;
  status: 'confirmed';
  ledger: number | null;
  createdAt?: Date;
}

export interface OrganizerFinanceResponse {
  eventId: string;
  status: string;
  platformFeeBps: number;
  grossRevenue: string;
  platformFee: string;
  netRevenue: string;
  tokens: Array<{
    token: string;
    gross: string;
    platformFee: string;
    net: string;
    withdrawable: string;
  }>;
  tiers: Array<{
    name: string;
    ticketName: string;
    token: string;
    currencyOrToken: string;
    price: number;
    quantity: number;
    sold: number;
    available: number;
    gross: string;
  }>;
  settlement: SettlementReceiptResponse | null;
}

export interface RecordSettlementResponse {
  settlement: SettlementReceiptResponse;
  deduplicated: boolean;
}

export class OrganizerFinanceService {
  static async getEventFinance(
    eventId: string,
    userId: string,
    provider: IPaymentsContractProvider = getPaymentsContractProvider(),
  ): Promise<OrganizerFinanceResponse> {
    const event = await this.getAuthorizedEvent(eventId, userId);
    const state = await provider.getEventFinancialState(
      event.onChainEventId as string,
    );

    const [orders, settlement] = await Promise.all([
      TicketOrder.find({
        eventTicket: event._id,
        status: 1,
      })
        .select('ticketType quantity amount')
        .lean(),
      SettlementReceipt.findOne({ eventTicket: event._id })
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    const tierSales = new Map<
      string,
      { sold: number; gross: bigint }
    >();
    const tokenSales = new Map<string, bigint>(
      event.ticketType.map((tier) => [tier.currencyOrToken, 0n]),
    );

    for (const order of orders) {
      const gross = this.toBigIntAmount(order.amount);
      const tier = tierSales.get(order.ticketType) || {
        sold: 0,
        gross: 0n,
      };
      tier.sold += order.quantity;
      tier.gross += gross;
      tierSales.set(order.ticketType, tier);

      const ticketTier = event.ticketType.find(
        (item) => item.ticketName === order.ticketType,
      );
      if (ticketTier) {
        const token = ticketTier.currencyOrToken;
        tokenSales.set(token, (tokenSales.get(token) || 0n) + gross);
      }
    }

    const platformFeeBps = state.platformFeeBps;
    const grossRevenue = state.totalRevenue;
    const platformFee = this.computePlatformFee(
      grossRevenue,
      platformFeeBps,
    );
    const netRevenue = grossRevenue - platformFee;

    const tiers = event.ticketType.map((tier) => {
      const sales = tierSales.get(tier.ticketName) || {
        sold: 0,
        gross: 0n,
      };
      return {
        name: tier.ticketName,
        ticketName: tier.ticketName,
        token: tier.currencyOrToken,
        currencyOrToken: tier.currencyOrToken,
        price: tier.price,
        quantity: tier.quantity,
        sold: sales.sold,
        available: Math.max(0, tier.quantity - sales.sold),
        gross: sales.gross.toString(),
      };
    });

    const tokens = Array.from(tokenSales.entries()).map(([token, gross]) => {
      const fee = this.computePlatformFee(gross, platformFeeBps);
      const net = gross - fee;
      return {
        token,
        gross: gross.toString(),
        platformFee: fee.toString(),
        net: net.toString(),
        withdrawable: net.toString(),
      };
    });

    return {
      eventId: event._id.toString(),
      status: event.eventStatus,
      platformFeeBps,
      grossRevenue: grossRevenue.toString(),
      platformFee: platformFee.toString(),
      netRevenue: netRevenue.toString(),
      tokens,
      tiers,
      settlement: settlement
        ? this.toSettlementReceiptResponse(settlement)
        : null,
    };
  }

  static async recordSettlement(
    eventId: string,
    userId: string,
    input: RecordSettlementInput,
    verifier: SorobanTransactionVerifier = BlockchainProvider.getInstance(),
  ): Promise<RecordSettlementResponse> {
    const parsed = settlementInputSchema.parse(input);
    const event = await this.getAuthorizedEvent(eventId, userId);

    if (event.eventStatus !== 'completed') {
      throw new ConflictError(
        'Event escrow is not released for settlement',
      );
    }

    const txHash = parsed.txHash.toLowerCase();
    const existing = await SettlementReceipt.findOne({ txHash }).lean();
    if (existing) {
      if (existing.eventTicket.toString() !== event._id.toString()) {
        throw new ConflictError(
          'Settlement transaction belongs to another event',
        );
      }
      return {
        settlement: this.toSettlementReceiptResponse(existing),
        deduplicated: true,
      };
    }

    const transaction = await verifier.fetchSorobanTransactionStatus(txHash);
    if (transaction.status !== 'SUCCESS') {
      throw new ConflictError(
        `Settlement transaction is ${transaction.status.toLowerCase()}`,
      );
    }

    try {
      const created = await SettlementReceipt.create({
        eventTicket: event._id,
        organizer: event.organizedBy,
        txHash,
        method: parsed.method,
        destination: parsed.destination,
        status: 'confirmed',
        ledger: transaction.ledger ?? null,
      });

      return {
        settlement: this.toSettlementReceiptResponse(created),
        deduplicated: false,
      };
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) {
        const replay = await SettlementReceipt.findOne({ txHash }).lean();
        if (replay && replay.eventTicket.toString() === event._id.toString()) {
          return {
            settlement: this.toSettlementReceiptResponse(replay),
            deduplicated: true,
          };
        }
      }
      throw error;
    }
  }

  private static async getAuthorizedEvent(
    eventId: string,
    userId: string,
  ): Promise<IEventTicket> {
    if (!userId) throw new UnauthorizedError();
    if (!mongoose.Types.ObjectId.isValid(eventId)) {
      throw new ValidationError('Invalid event ID');
    }

    const event = await EventTicket.findById(eventId).lean();
    if (!event) throw new NotFoundError('Event not found');

    if (event.organizedBy.toString() !== userId.toString()) {
      throw new ForbiddenError(
        'Only the event organizer can access this finance data',
      );
    }

    if (!event.onChainEventId) {
      throw new ValidationError('Event has no on-chain identifier linked');
    }

    try {
      assertValidSorobanSymbol(event.onChainEventId, 'onChainEventId');
    } catch {
      throw new ValidationError(
        'onChainEventId must be a valid Soroban Symbol',
      );
    }

    return event as IEventTicket;
  }

  private static computePlatformFee(
    grossRevenue: bigint,
    platformFeeBps: number,
  ): bigint {
    if (
      !Number.isInteger(platformFeeBps) ||
      platformFeeBps < 0 ||
      platformFeeBps > 10_000
    ) {
      throw new ValidationError('Invalid platform fee');
    }
    return (grossRevenue * BigInt(platformFeeBps)) / 10_000n;
  }

  private static toBigIntAmount(amount: number): bigint {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new ValidationError('Invalid ticket order amount');
    }
    return BigInt(Math.round(amount));
  }

  private static toSettlementReceiptResponse(
    receipt: ISettlementReceipt | Record<string, unknown>,
  ): SettlementReceiptResponse {
    const value = receipt as unknown as {
      txHash: string;
      method: SettlementMethod;
      destination: string;
      status: 'confirmed';
      ledger?: number | null;
      createdAt?: Date;
    };

    return {
      txHash: value.txHash,
      method: value.method,
      destination: value.destination,
      status: value.status,
      ledger: value.ledger ?? null,
      createdAt: value.createdAt,
    };
  }
}
