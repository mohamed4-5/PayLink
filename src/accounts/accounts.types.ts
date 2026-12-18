export type AccountRole =
  | 'CUSTOMER'
  | 'AGENT'
  | 'SUPPORT'
  | 'ADMIN'
  | 'FINANCE'
  | 'SYSTEM';

export interface AuthUser {
  sub: string;
  phone: string;
  role: AccountRole;
}

export interface AccountResponse {
  id: string;
  name: string;
  phone: string;
  role: AccountRole;
  verification_level: 'BASIC' | 'VERIFIED';
  status: 'ACTIVE' | 'BLOCKED';
  created_at: Date;
}

export interface RegisterDto {
  name: string;
  phone: string;
  password: string;
}

export interface LoginDto {
  phone: string;
  password: string;
}