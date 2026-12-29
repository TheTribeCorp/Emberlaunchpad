import type { Wallet } from 'xrpl';

export type NetworkKey = 'mainnet' | 'testnet' | 'devnet';

export interface NetworkInfo {
  key: NetworkKey;
  id: number;
  label: string;
  chain: string;
  wss: string;
  rpc: string;
  explorer: string;
  faucet: string | null;
  isTest: boolean;
}

export type TxStepId =
  | 'fundIssuer'
  | 'fundPool'
  | 'feePayment'
  | 'issuerRipple'
  | 'issuerLock'
  | 'issuerDomain'
  | 'poolTrust'
  | 'devTrust'
  | 'issuePool'
  | 'issueDev'
  | 'ammCreate'
  | 'lockIssuerKey'
  | 'lockIssuerMaster'
  | 'lockPoolKey'
  | 'lockPoolMaster';

export type TokenTxs = Partial<Record<TxStepId, string>>;

export interface Token {
  id: string;
  network: NetworkKey;
  issuer: string;
  owner: string;
  pool: string;
  name: string;
  ticker: string;
  description: string;
  logoUrl: string | null;
  website: string | null;
  twitter: string | null;
  telegram: string | null;
  supply: string;
  liquidityXrp: string;
  devPercent: number;
  poolPercent: number;
  tradingFee: number;
  currencyCode: string;
  lpTokenCurrency: string;
  lpTokenIssuer: string;
  txs: TokenTxs;
  ammCreateHash: string;
  feePercent: number;
  feeXrp: string;
  feeDrops: string;
  feeTxHash: string | null;
  feeAddress: string | null;
  source: 'web' | 'telegram' | string;
  telegramUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TokenMetaInput {
  name: string;
  description: string;
  logoUrl: string | null;
  website: string | null;
  twitter: string | null;
  telegram: string | null;
}

export interface RegisterLaunchInput extends TokenMetaInput {
  network: NetworkKey;
  owner: string;
  issuer: string;
  pool: string;
  ticker: string;
  supply: string;
  liquidityXrp: string;
  devPercent: number;
  tradingFee: number;
  txs: TokenTxs;
  ammCreateHash: string;
}

export type WalletConnection =
  | {
      kind: 'local';
      address: string;
      network: NetworkKey;
      wallet: Wallet;
      source: string;
    };

export interface AuthSession {
  token: string;
  address: string;
  network: NetworkKey;
  purpose: 'launch' | 'edit' | 'escrow';
  expiresAt: number;
}

export interface ReserveInfo {
  baseDrops: string;
  incDrops: string;
  live: boolean;
}
