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

export type PresaleStatus = 'draft' | 'live' | 'filled' | 'launching' | 'launched' | 'failed' | 'refunded';

export interface Presale {
  id: string;
  network: NetworkKey;
  owner: string;
  issuer: string;
  escrow: string;
  currencyCode: string;
  name: string;
  ticker: string;
  description: string;
  logoUrl: string | null;
  website: string | null;
  twitter: string | null;
  telegram: string | null;
  supply: string;
  devPercent: number;
  investorPercent: number;
  lpPercent: number;
  devTokens: string;
  investorTokens: string;
  lpTokens: string;
  goalDrops: string;
  goalXrp: string;
  softCapDrops: string;
  softCapXrp: string;
  raisedDrops: string;
  raisedXrp: string;
  progress: number;
  durationHours: number;
  devLockDays: number;
  tradingFee: number;
  startsAt: number | null;
  endsAt: number | null;
  launchAt: number | null;
  status: PresaleStatus;
  milestones: number[];
  feeDrops: string;
  feeXrp: string;
  feeAddress: string | null;
  feeTxHash: string | null;
  txs: Record<string, string>;
  ammCreateHash: string | null;
  tokenId: string | null;
  error: string | null;
  filledAt: number | null;
  launchedAt: number | null;
  refundedAt: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface PresaleStats {
  xrpRaisedDrops: string;
  xrpRaised: string;
  presalesLaunched: number;
  presalesActive: number;
  presalesTotal: number;
}

export interface PresaleSetup {
  issuer: string;
  escrow: string;
  currencyCode: string;
  feeAddress: string;
  devTrustRequired: boolean;
  launchDomain?: string | null;
  issuerFundingDrops: string;
  escrowFundingDrops: string;
  devTrustReserveDrops: string;
  feeBufferDrops: string;
  feeDrops: string;
  totalDrops: string;
  reservesLive: boolean;
}

export type PresaleSetupStepId = 'fundIssuer' | 'fundEscrow' | 'feePayment' | 'devTrust';

export interface ReserveInfo {
  baseDrops: string;
  incDrops: string;
  live: boolean;
}

export interface MarketToken {
  network: NetworkKey;
  issuer: string;
  ticker: string;
  name: string;
  logoUrl: string | null;
  currencyCode: string;
  owner: string;
  source: string;
  createdAt: string;
  /** XRP per token in the AMM pool, or null when the pool cannot be read. */
  price: number | null;
  liquidityXrp: number | null;
  poolXrpDrops: string | null;
  poolTokens: string | null;
  tradingFee: number | null;
  feeRate: number | null;
  change24h: number | null;
  spark: number[];
}

export interface MarketResponse {
  network: NetworkKey;
  updatedAt: string;
  tokens: MarketToken[];
}

export interface EarningsToken {
  issuer: string;
  ticker: string;
  feeDrops: string;
  feeXrp: string;
  count: number;
  botCount: number;
  websiteCount: number;
  lastAt: string;
}

export interface EarningsTrade {
  id: string;
  side: 'buy' | 'sell' | string;
  issuer: string | null;
  ticker: string;
  feeDrops: string;
  feeXrp: string;
  tradeXrp: string;
  traderAddress: string | null;
  source: 'bot' | 'website';
  txHash: string | null;
  createdAt: string;
}

export interface EarningsResponse {
  network: NetworkKey;
  address: string;
  totalFeeDrops: string;
  totalFeeXrp: string;
  tradeCount: number;
  botCount: number;
  websiteCount: number;
  tokens: EarningsToken[];
  trades: EarningsTrade[];
}

export interface PortfolioHolding {
  issuer: string;
  ticker: string;
  name: string;
  logoUrl: string | null;
  currencyCode: string;
  balance: string;
  price: number | null;
  valueXrp: number | null;
}

/* ---------- xrpl.to market data ---------- */

export type XrplCategory = 'hot' | 'trending' | 'new' | 'all';

export interface XrplToken {
  md5: string;
  issuer: string;
  currency: string;
  slug: string;
  name: string;
  ticker: string;
  priceXrp: number | null;
  priceUsd: number | null;
  change5m: number | null;
  change1h: number | null;
  change24h: number | null;
  change7d: number | null;
  volume24hXrp: number | null;
  marketcap: number | null;
  holders: number | null;
  tvl: number | null;
  createdAt: string | null;
  logoUrl: string | null;
  verified: boolean;
  tags: string[];
}

export interface XrplTokenList {
  category: XrplCategory;
  total: number;
  updatedAt: string;
  tokens: XrplToken[];
  attribution: string;
}

export interface XrplTokenDetail extends XrplToken {
  description: string;
  supply: string | null;
  mintSupply: string | null;
  creator: string | null;
  creatorHoldingPercent: number | null;
  ammAccount: string | null;
  ammCreator: string | null;
  ammXrp: number | null;
  ammLockedPercent: number | null;
  lpBurnedPercent: number | null;
  tradingFee: number | null;
  top10Percent: number | null;
  origin: string | null;
  tokenType: string | null;
  website: string | null;
  twitter: string | null;
  telegram: string | null;
}

export interface XrplTokenDetailResponse {
  token: XrplTokenDetail;
  attribution: string;
}

/** [time (ms), open, high, low, close, volume] */
export type OhlcCandle = [number, number, number, number, number, number];

export interface OhlcResponse {
  id: string;
  range: string;
  interval: string;
  resolution: number | null;
  vsCurrency: string;
  candles: OhlcCandle[];
  attribution: string;
}

export interface XrplTrade {
  hash: string;
  account: string;
  side: 'buy' | 'sell';
  price: number | null;
  xrp: number | null;
  tokens: number | null;
  time: string | null;
  isAmm: boolean;
}

export interface XrplHistoryResponse {
  md5: string;
  trades: XrplTrade[];
  attribution: string;
}

export interface PortfolioResponse {
  network: NetworkKey;
  address: string;
  exists: boolean;
  xrpBalance: string;
  xrpDrops: string;
  ownerCount: number;
  holdings: PortfolioHolding[];
  totalValueXrp: number;
}
