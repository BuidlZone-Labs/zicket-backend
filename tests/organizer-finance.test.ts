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

describe('OrganizerFinanceService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('requires authentication', async () => {
    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        '',
        {
          txHash: 'tx-1',
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
      ),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('rejects a caller who is not the organizer', async () => {
    mockEventLookup(event);

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        new mongoose.Types.ObjectId().toString(),
        {
          txHash: 'tx-1',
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
          txHash: 'tx-1',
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
      txHash: 'tx-1',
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
      fetchSorobanTransactionStatus: jest.fn(),
    };

    await expect(
      OrganizerFinanceService.recordSettlement(
        eventId.toString(),
        organizerId.toString(),
        {
          txHash: 'TX-1',
          method: 'withdraw_revenue',
          destination: 'GDEST',
        },
        verifier,
      ),
    ).resolves.toMatchObject({
      deduplicated: true,
      settlement: { txHash: 'tx-1', status: 'confirmed' },
    });
    expect(verifier.fetchSorobanTransactionStatus).not.toHaveBeenCalled();
  });

  it('returns live gross, fee, net, tier, and token balances', async () => {
    mockEventLookup(event);
    (TicketOrder.find as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { ticketType: 'General', quantity: 2, amount: 200 },
        ]),
      }),
    });
    (SettlementReceipt.findOne as jest.Mock).mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });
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
      tokens: [
        {
          token: 'USDC',
          gross: '200',
          platformFee: '5',
          net: '195',
          withdrawable: '195',
        },
      ],
      tiers: [
        {
          ticketName: 'General',
          sold: 2,
          available: 8,
          gross: '200',
        },
      ],
      settlement: null,
    });
  });
});
