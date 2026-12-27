export type LedgerEntryType =
  | 'TOP_UP'
  | 'HOLD'
  | 'CHARGE'
  | 'FEE'
  | 'RELEASE'
  | 'COMMISSION'
  | 'COMMISSION_REVERSAL'
  | 'REFUND';

export type LedgerBucket = 'AVAILABLE' | 'HELD';

export interface LedgerEntryInput {
  walletId: string;
  entryType: LedgerEntryType;
  bucket: LedgerBucket;
  amountPiasters: string;
  paymentId?: string | null;
  refundRequestId?: string | null;
}

export interface LedgerTransactionResult {
  groupId: string;
  entriesCount: number;
}
