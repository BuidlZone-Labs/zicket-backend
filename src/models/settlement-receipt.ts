import mongoose, { Document, Schema } from 'mongoose';

export type SettlementMethod =
  | 'withdraw_revenue'
  | 'withdraw_all_tokens';

export interface ISettlementReceipt extends Document {
  eventTicket: mongoose.Types.ObjectId;
  organizer: mongoose.Types.ObjectId;
  txHash: string;
  method: SettlementMethod;
  destination: string;
  status: 'confirmed';
  ledger?: number | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const settlementReceiptSchema = new Schema<ISettlementReceipt>(
  {
    eventTicket: {
      type: Schema.Types.ObjectId,
      ref: 'EventTicket',
      required: true,
    },
    organizer: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    txHash: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    method: {
      type: String,
      required: true,
      enum: ['withdraw_revenue', 'withdraw_all_tokens'],
    },
    destination: { type: String, required: true, trim: true },
    status: {
      type: String,
      required: true,
      enum: ['confirmed'],
      default: 'confirmed',
    },
    ledger: { type: Number, default: null },
  },
  { timestamps: true },
);

settlementReceiptSchema.index({ eventTicket: 1, createdAt: -1 });

const SettlementReceipt = mongoose.model<ISettlementReceipt>(
  'SettlementReceipt',
  settlementReceiptSchema,
);

export default SettlementReceipt;
