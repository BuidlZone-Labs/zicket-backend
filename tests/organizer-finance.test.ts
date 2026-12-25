import mongoose from 'mongoose';
import EventTicket from '../src/models/event-ticket';
import SettlementReceipt from '../src/models/settlement-receipt';
import TicketOrder from '../src/models/ticket-order';
import { OrganizerFinanceService } from '../src/services/organizer-finance.service';

jest.mock('../src/models/event-ticket', () => ({
  __esModule: true,
  default: { findById: jest.fn() },
}));

jest.mock('../src/models/settlement-receipt', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
}));

jest.mock('../src/models/ticket-order', () => ({
  __esModule: true,
  default: { find: jest.fn() },
}));

const VALID_TX_HASH = 'a'.repeat(64);
const VALID_CONTRACT_ID =
  'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';

const eventId = new mongoose.Types.ObjectId();
const organizerId = new mongoose.Types.ObjectId();
const event = {
  _id: eventId,
  organizedBy: organizerId,
  onChainEventId: 'EVENT_1',
  eventStatus: 'completed',
  ticketType: [
    {
      ticketName: 'General',
      currencyOrToken: 'USDC',
      price: 100,
      quantity: 10,
    },
  ],
};

const mockEventLookup = (value: typeof event | null) => {
  (EventTicket.findById as jest.Mock).mockReturnValue({
    lean: jest.fn().mockResolvedValue(value),
  });
};

const mockOrders = (
  orders: Array<{ ticketType: string; quantity: number; amount: number }>,
) => {
  (TicketOrder.find as jest.Mock).mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(orders),
    }),
  });
};

const mockLatestSettlement = (value: unknown) => {
  (SettlementReceipt.findOne as jest.Mock).mockReturnValue({
    sort: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(value),
    }),
  });
};

describe('OrganizerFinanceService', () => {
  const originalContractId = process.env.PAYMENTS_CONTRACT_ID;
  const originalEvmRpc = process.env.BLOCKCHAIN_RPC_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PAYMENTS_CONTRACT_ID = VALID_CONTRACT_ID;
    delete process.env.BLOCKCHAIN_RPC_URL;
  });

  afterAll(() => {
    if (originalContractId === undefined) {
      delete process.env.PAYMENTS_CONTRACT_ID;
    } else {
      process.env.PAYMENTS_CONTRACT_ID = originalContractId;
    }
    if (originalEvmRpc === undefined) {
      delete process.env.BLOCKCHAIN_RPC_URL;
    } else {
      process.env.BLOCKCHAIN_RPC_URL = originalEvmRpc;
    }
  });

  it('rejects malformed txHash values before checking chain state', async () => {
    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: 'not-a-valid-hash',
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
      ),
    ).rejects.toThrow(/64-character hexadecimal/i);
  });

  it('requires authentication without requiring BLOCKCHAIN_RPC_URL', async () => {
    await expect(
      OrganizerFinanceService.recordSettlement(eventId.toString(), '', {
        txHash: VALID_TX_HASH,
        method: 'withdraw_revenue',
        destination: 'GDEST',
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('rejects a caller who is not the organizer', async () => {
    mockEventLookup(event);

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        new mongoose.Types.ObjectId().toString(),
        {
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects settlement before escrow release', async () => {
    mockEventLookup({ ...event, eventStatus: 'ongoing' });

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('deduplicates a replayed transaction hash', async () => {
    mockEventLookup(event);
    const receipt = {
      eventTicket: eventId,
      txHash: VALID_TX_HASH,
      method: 'withdraw_revenue',
      destination: 'GDEST',
      status: 'confirmed',
      ledger: 123,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    (SettlementReceipt.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(receipt),
    });
    const verifier = {
      verifySettlementTransaction: jest.fn(),
    };

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: VALID_TX_HASH.toUpperCase(),
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
        verifier,
      ),
    ).resolves.toMatchObject({
      deduplicated: true,
      settlement: { txHash: VALID_TX_HASH, status: 'confirmed' },
    });
    expect(verifier.verifySettlementTransaction).not.toHaveBeenCalled();
  });

  it('rejects a successful transaction whose withdrawal details do not match', async () => {
    mockEventLookup(event);
    (SettlementReceipt.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    const verifier = {
      verifySettlementTransaction: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        ledger: 456,
        contractId: VALID_CONTRACT_ID,
        method: 'withdraw_revenue',
        eventId: 'OTHER_EVENT',
        destination: 'GDEST',
      }),
    };

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
        verifier,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(SettlementReceipt.create).not.toHaveBeenCalled();
  });

  it('rejects a successful transaction with unverified invocation details', async () => {
    mockEventLookup(event);
    (SettlementReceipt.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    const verifier = {
      verifySettlementTransaction: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        ledger: 456,
      }),
    };

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
        verifier,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(SettlementReceipt.create).not.toHaveBeenCalled();
  });

  it('persists a verified withdrawal receipt', async () => {
    mockEventLookup(event);
    (SettlementReceipt.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    const createdReceipt = {
      eventTicket: eventId,
      organizer: organizerId,
      txHash: VALID_TX_HASH,
      method: 'withdraw_revenue',
      destination: 'GDEST',
      status: 'confirmed',
      ledger: 789,
      createdAt: new Date('2026-01-02T00:00:00Z'),
    };
    (SettlementReceipt.create as jest.Mock).mockResolvedValue(createdReceipt);
    const verifier = {
      verifySettlementTransaction: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        ledger: 789,
        contractId: VALID_CONTRACT_ID,
        method: 'withdraw_revenue',
        eventId: 'EVENT_1',
        destination: 'GDEST',
      }),
    };

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
        verifier,
      ),
    ).resolves.toMatchObject({
      deduplicated: false,
      settlement: {
        txHash: VALID_TX_HASH,
        method: 'withdraw_revenue',
        destination: 'GDEST',
        status: 'confirmed',
        ledger: 789,
      },
    });
  });

  it('returns 409 for a concurrent cross-event replay', async () => {
    mockEventLookup(event);
    const otherEventId = new mongoose.Types.ObjectId();
    (SettlementReceipt.findOne as jest.Mock)
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue(null),
      })
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          eventTicket: otherEventId,
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
          status: 'confirmed',
        }),
      });
    (SettlementReceipt.create as jest.Mock).mockRejectedValue({ code: 11000 });
    const verifier = {
      verifySettlementTransaction: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        ledger: 789,
        contractId: VALID_CONTRACT_ID,
        method: 'withdraw_revenue',
        eventId: 'EVENT_1',
        destination: 'GDEST',
      }),
    };

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: VALID_TX_HASH,
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
        verifier,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Settlement transaction belongs to another event',
    });
  });

  it('returns live contract balances and exact fractional USD order estimates', async () => {
    mockEventLookup(event);
    mockOrders([
      { ticketType: 'General', quantity: 1, amount: 1.25 },
      { ticketType: 'General', quantity: 1, amount: 0.49 },
    ]);
    mockLatestSettlement(null);
    const provider = {
      getEventFinancialState: jest.fn().mockResolvedValue({
        onChainEventId: 'EVENT_1',
        withdrawableRatioBps: null,
        cancelLedger: null,
        organizerWithdrawn: false,
        totalRevenue: 1000n,
        platformFeeBps: 250,
      }),
      getPlatformFeeBps: jest.fn(),
    };

    await expect(
      OrganizerFinanceService.getEventFinance(
        eventId.toString(),
        organizerId.toString(),
        provider,
      ),
    ).resolves.toMatchObject({
      grossRevenue: '1000',
      platformFee: '25',
      netRevenue: '975',
      organizerWithdrawn: false,
      withdrawableRatioBps: null,
      withdrawableAmount: '975',
      tokens: [
        {
          token: 'USDC',
          denomination: 'USD',
          source: 'orders_estimate',
          gross: '1.74',
          platformFee: '0.0435',
          net: '1.6965',
          withdrawable: null,
        },
      ],
      tiers: [
        {
          ticketName: 'General',
          sold: 2,
          available: 8,
          gross: '1.74',
          unmatched: false,
        },
      ],
      settlement: null,
    });
  });

  it('preserves completed sales when a tier has been renamed or removed', async () => {
    mockEventLookup({
      ...event,
      ticketType: [
        {
          ticketName: 'Standard',
          currencyOrToken: 'USDC',
          price: 100,
          quantity: 10,
        },
      ],
    });
    mockOrders([{ ticketType: 'General', quantity: 2, amount: 200 }]);
    mockLatestSettlement(null);
    const provider = {
      getEventFinancialState: jest.fn().mockResolvedValue({
        onChainEventId: 'EVENT_1',
        withdrawableRatioBps: null,
        cancelLedger: null,
        organizerWithdrawn: false,
        totalRevenue: 1000n,
        platformFeeBps: 250,
      }),
      getPlatformFeeBps: jest.fn(),
    };

    const result = await OrganizerFinanceService.getEventFinance(
      eventId.toString(),
      organizerId.toString(),
      provider,
    );

    expect(result.tiers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ticketName: 'Standard',
          sold: 0,
          available: 10,
          gross: '0',
          unmatched: false,
        }),
        expect.objectContaining({
          ticketName: 'General',
          token: 'UNCLASSIFIED',
          sold: 2,
          available: 0,
          gross: '200',
          unmatched: true,
        }),
      ]),
    );
    expect(result.tokens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          token: 'UNCLASSIFIED',
          denomination: 'USD',
          source: 'orders_estimate',
          gross: '200',
          platformFee: '5',
          net: '195',
        }),
      ]),
    );
  });

  it('reports zero withdrawable when already withdrawn on-chain', async () => {
    mockEventLookup(event);
    mockOrders([{ ticketType: 'General', quantity: 2, amount: 200 }]);
    mockLatestSettlement(null);
    const provider = {
      getEventFinancialState: jest.fn().mockResolvedValue({
        onChainEventId: 'EVENT_1',
        withdrawableRatioBps: 5000,
        cancelLedger: 123,
        organizerWithdrawn: true,
        totalRevenue: 1000n,
        platformFeeBps: 250,
      }),
      getPlatformFeeBps: jest.fn(),
    };

    const result = await OrganizerFinanceService.getEventFinance(
      eventId.toString(),
      organizerId.toString(),
      provider,
    );

    expect(result.organizerWithdrawn).toBe(true);
    expect(result.withdrawableAmount).toBe('0');
    expect(result.tokens[0].withdrawable).toBe('0');
  });
});
