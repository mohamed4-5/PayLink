export type TopUpMethod = 'CARD' | 'AGENT_CASH';

export interface TopUpRequest {
  amountPiasters: string;
  method: TopUpMethod;
  cardNumber?: string;
  agentAccountId?: string;
}

export interface TopUpResult {
  groupId: string;
  method: TopUpMethod;
  amountPiasters: string;
  feePiasters: string;
  totalPiasters: string;
  status: 'COMPLETED';
}
