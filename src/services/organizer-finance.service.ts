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
  computeOrganizerPayout,
  computeWithdrawableAmount,
} from '../utils/proportional-cancellation';
import { assertValidSorobanSymbol } from '../utils/soroban-symbol';

const USD_DECIMAL_PLACES = 6;
const USD_DECIMAL_SCALE = 10n ** BigInt(USD_DECIMAL_PLACES);
const UNCLASSIFIED_TOKEN = 'UNCLASSIFIED';

const settlementInputSchema = z.object({
  txHash: z
    .string()
    .trim()
    .regex(
      /^[0-9a-fA-F]{64}$/,
      'txHash must be a 64-character hexadecimal string',
    ),
  method: z.enum(['withdraw_revenue', 'withdraw_all_tokens']),
  destination: z.string().trim().min(1),
});

export type RecordSettlementInput = z.infer<typeof settlementInputSchema>;

export interface ExpectedSettlementDetails {
  contractId: string;
  eventId: string;
  method: SettlementMethod;
  destination: string;
}

export interface SorobanSettlementVerificationResult {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  ledger?: number;
  createdAt?: number;
  contractId?: string;
  method?: string;
  eventId?: string;
  destination?: string;
}

export interface SorobanTransactionVerifier {
  verifySettlementTransaction(
    txHash: string,
    expected: ExpectedSettlementDetails,
  ): Promise<SorobanSettlementVerificationResult>;
}

function getDefaultSorobanSettlementVerifier(): SorobanTransactionVerifier {
  return {
    async verifySettlementTransaction(
      txHash: string,
      expected: ExpectedSettlementDetails,
    ): Promise<SorobanSettlementVerificationResult> {
      const sorobanRpcUrl = process.env.SOROBAN_RPC_URL;
      if (!sorobanRpcUrl) {
        throw new Error('SOROBAN_RPC_URL is not configured in .env');
      }

      // Lazy load to avoid pulling @stellar/stellar-sdk into unit tests.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Address, rpc, scValToNative, xdr } = require('@stellar/stellar-sdk');
      const server = new rpc.Server(sorobanRpcUrl, {
        allowHttp: sorobanRpcUrl.startsWith('http://'),
      });
      const response = await server.getTransaction(txHash);

      if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
        return {
          status: 'FAILED',
          ledger: response.ledger,
          createdAt: response.createdAt,
        };
      }

      if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        return { status: 'NOT_FOUND' };
      }

      const baseResult: SorobanSettlementVerificationResult = {
        status: 'SUCCESS',
        ledger: response.ledger,
        createdAt: response.createdAt,
      };

      const envelopeRaw = response.envelopeXdr;
      if (!envelopeRaw) {
        return baseResult;
      }

      const envelope =
        typeof envelopeRaw === 'string'
          ? xdr.TransactionEnvelope.fromXDR(envelopeRaw, 'base64')
          : envelopeRaw;

      const switchName = envelope.switch?.().name;
      const operations =
        switchName === 'envelopeTypeTxFeeBump'
          ? envelope.feeBump().tx().innerTx().v1().tx().operations()
          : switchName === 'envelopeTypeTx'
            ? envelope.v1().tx().operations()
            : switchName === 'envelopeTypeTxV0'
              ? envelope.v0().tx().operations()
              : [];

      for (const op of operations) {
        const body = op.body?.();
        if (body?.switch?.().name !== 'invokeHostFunction') continue;

        const hostFunction = body.invokeHostFunctionOp().hostFunction();
        if (hostFunction.switch?.().name !== 'hostFunctionTypeInvokeContract') {
          continue;
        }

        const invokeContract = hostFunction.invokeContract();
        const contractId = Address.fromScAddress(
          invokeContract.contractAddress(),
        ).toString();
        const method = invokeContract.functionName().toString();
        const args = invokeContract.args().map((arg: unknown) => {
          try {
            return scValToNative(arg);
          } catch {
            return undefined;
          }
        });

        const hasEventId = args.some(
          (arg: unknown) => typeof arg === 'string' && arg === expected.eventId,
        );
        const hasDestination = args.some(
          (arg: unknown) =>
            typeof arg === 'string' && arg === expected.destination,
        );

        if (
          contractId === expected.contractId &&
          method === expected.method &&
          hasEventId &&
          hasDestination
        ) {
          return {
            ...baseResult,
            contractId,
            method,
            eventId: expected.eventId,
            destination: expected.destination,
          };
        }
      }

      return baseResult;
    },
  };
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
  organizerWithdrawn: boolean;
  withdrawableRatioBps: number | null;
  withdrawableAmount: string;
  tokens: Array<{
    token: string;
    denomination: 'USD';
    source: 'orders_estimate';
    gross: string;
    platformFee: string;
    net: string;
    withdrawable: string | null;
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
    unmatched: boolean;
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
    const tierByName = new Map(
      event.ticketType.map((tier) => [tier.ticketName, tier]),
    );

    for (const order of orders) {
      const gross = this.toScaledUsdAmount(order.amount);
      const tier = tierSales.get(order.ticketType) || {
        sold: 0,
        gross: 0n,
      };
      tier.sold += order.quantity;
      tier.gross += gross;
      tierSales.set(order.ticketType, tier);

      const ticketTier = tierByName.get(order.ticketType);
      const token = ticketTier ? ticketTier.currencyOrToken : UNCLASSIFIED_TOKEN;
      tokenSales.set(token, (tokenSales.get(token) || 0n) + gross);
    }

    const platformFeeBps = state.platformFeeBps;
    const grossRevenue = state.totalRevenue;
    const platformFee = this.computePlatformFee(
      grossRevenue,
      platformFeeBps,
    );
    const netRevenue = grossRevenue - platformFee;
    const withdrawableAmount = state.organizerWithdrawn
      ? 0n
      : state.withdrawableRatioBps !== null
        ? computeOrganizerPayout(
            computeWithdrawableAmount(
              grossRevenue,
              state.withdrawableRatioBps,
            ),
            platformFeeBps,
          )
        : netRevenue;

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
        gross: this.formatScaledUsdAmount(sales.gross),
        unmatched: false,
      };
    });

    for (const [legacyTierName, sales] of tierSales.entries()) {
      if (tierByName.has(legacyTierName)) continue;
      tiers.push({
        name: legacyTierName,
        ticketName: legacyTierName,
        token: UNCLASSIFIED_TOKEN,
        currencyOrToken: UNCLASSIFIED_TOKEN,
        price: 0,
        quantity: 0,
        sold: sales.sold,
        available: 0,
        gross: this.formatScaledUsdAmount(sales.gross),
        unmatched: true,
      });
    }

    const tokens = Array.from(tokenSales.entries()).map(([token, gross]) => {
      const fee = this.computePlatformFee(gross, platformFeeBps);
      const net = gross - fee;
      return {
        token,
        denomination: 'USD' as const,
        source: 'orders_estimate' as const,
        gross: this.formatScaledUsdAmount(gross),
        platformFee: this.formatScaledUsdAmount(fee),
        net: this.formatScaledUsdAmount(net),
        withdrawable: state.organizerWithdrawn ? '0' : null,
      };
    });

    return {
      eventId: event._id.toString(),
      status: event.eventStatus,
      platformFeeBps,
      grossRevenue: grossRevenue.toString(),
      platformFee: platformFee.toString(),
      netRevenue: netRevenue.toString(),
      organizerWithdrawn: state.organizerWithdrawn,
      withdrawableRatioBps: state.withdrawableRatioBps,
      withdrawableAmount: withdrawableAmount.toString(),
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
    verifier?: SorobanTransactionVerifier,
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

    const configuredContractId = process.env.PAYMENTS_CONTRACT_ID || '';
    if (!verifier && !configuredContractId) {
      throw new Error(
        'PAYMENTS_CONTRACT_ID must be configured to verify settlement transactions',
      );
    }

    const expected: ExpectedSettlementDetails = {
      contractId: configuredContractId,
      eventId: event.onChainEventId as string,
      method: parsed.method,
      destination: parsed.destination,
    };

    const activeVerifier = verifier ?? getDefaultSorobanSettlementVerifier();
    const transaction = await activeVerifier.verifySettlementTransaction(
      txHash,
      expected,
    );
    if (transaction.status !== 'SUCCESS') {
      throw new ConflictError(
        `Settlement transaction is ${transaction.status.toLowerCase()}`,
      );
    }

    if (
      !transaction.contractId ||
      !transaction.method ||
      !transaction.eventId ||
      !transaction.destination
    ) {
      throw new ConflictError(
        'Settlement transaction details could not be verified',
      );
    }

    if (
      configuredContractId &&
      transaction.contractId !== configuredContractId
    ) {
      throw new ConflictError(
        'Settlement transaction does not target the configured payments contract',
      );
    }

    if (transaction.method !== parsed.method) {
      throw new ConflictError(
        'Settlement transaction method does not match request',
      );
    }

    if (transaction.eventId !== event.onChainEventId) {
      throw new ConflictError(
        'Settlement transaction event does not match request',
      );
    }

    if (transaction.destination !== parsed.destination) {
      throw new ConflictError(
        'Settlement transaction destination does not match request',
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
        if (replay) {
          if (replay.eventTicket.toString() !== event._id.toString()) {
            throw new ConflictError(
              'Settlement transaction belongs to another event',
            );
          }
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

  private static toScaledUsdAmount(amount: number): bigint {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new ValidationError('Invalid ticket order amount');
    }
    const fixed = amount.toFixed(USD_DECIMAL_PLACES);
    const [whole, fraction = ''] = fixed.split('.');
    return (
      BigInt(whole) * USD_DECIMAL_SCALE +
      BigInt(fraction.padEnd(USD_DECIMAL_PLACES, '0'))
    );
  }

  private static formatScaledUsdAmount(amount: bigint): string {
    const whole = amount / USD_DECIMAL_SCALE;
    const fraction = amount % USD_DECIMAL_SCALE;
    if (fraction === 0n) {
      return whole.toString();
    }
    const trimmed = fraction
      .toString()
      .padStart(USD_DECIMAL_PLACES, '0')
      .replace(/0+$/, '');
    return `${whole.toString()}.${trimmed}`;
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
