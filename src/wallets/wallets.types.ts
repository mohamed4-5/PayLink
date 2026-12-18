export interface WalletResponse {
  id: string;
  account_id: string;
  kind: 'USER';
  currency: 'EGP';
  created_at: Date;
}

export interface WalletBalance {
  available_piasters: string;
  held_piasters: string;
}
