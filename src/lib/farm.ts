import { Client, type SubmittableTransaction, type Wallet } from 'xrpl';
import { apiGet, apiPost } from './api';
import { signInWithWallet } from './auth';
import { getNetwork } from './networks';
import { parseXrpToDrops } from './tokens';
import type { NetworkKey, WalletConnection } from './types';

export const AMM_DEPOSIT_SINGLE = 0x00080000;
export const AMM_DEPOSIT_TWO = 0x00100000;

export type FarmMode = 'xrp' | 'ember' | 'both';

export interface FarmPoolSummary {
  id: string;
  network: NetworkKey;
  issuer: string;
  name: string;
  ticker: string;
  rewardTicker: string;
  season: number;
}

export interface FarmClaim {
  id: string;
  amount: string;
  status: 'pending' | 'paid' | 'failed' | string;
  txHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FarmRewardWallet {
  configured: boolean;
  address: string | null;
  tokenBalance: string | null;
  ready: boolean;
}

export interface FarmPoolView {
  id: string;
  network: NetworkKey;
  issuer: string;
  name: string;
  ticker: string;
  currencyCode: string;
  rewardTicker: string;
  rewardCurrency: string;
  rewardIssuer: string;
  tokenTrustLimit: string;
  ammAccount: string;
  lpCurrency: string;
  lpIssuer: string;
  xrpReserve: number;
  tokenReserve: number;
  priceXrp: number;
  totalLp: number;
  tradingFeePercent: number;
  tvlXrp: number;
}

export interface FarmCampaignView {
  id: string;
  season: number;
  status: 'active' | 'upcoming' | 'ended';
  startsAt: string;
  endsAt: string;
  lastSyncAt: string;
  rewardBudget: string;
  rewardBudgetMicros: string;
  emissionPerDay: string;
  minClaim: string;
  aprPercent: number;
  registeredFarmers: number;
  registeredLp: string;
  totalPending: string;
  totalClaimed: string;
  rewardWallet: FarmRewardWallet;
}

export interface FarmWalletView {
  address: string;
  xrpBalance: number | null;
  tokenBalance: string;
  lpBalance: string;
  emberTrustLine: boolean;
  lpTrustLine: boolean;
  registered: boolean;
  pendingMicros: string;
  pendingRewards: string;
  claimedRewards: string;
  poolSharePercent: number;
  farmLpSharePercent: number;
  estimatedDailyRewards: string;
  minClaim: string;
  canClaim: boolean;
  claims: FarmClaim[];
}

export interface FarmView {
  pool: FarmPoolView;
  campaign: FarmCampaignView;
  wallet: FarmWalletView | null;
}

export interface LiquidityQuote {
  lpOut: number;
  poolSharePercent: number;
  usedXrp: number;
  usedToken: number;
}

/* ---------- Amount input helpers ---------- */

/** Keep a typed amount non-negative and at most 6 decimals. */
export function sanitizeAmountInput(value: string): string {
  let clean = value.replace(/,/g, '').replace(/[^\d.]/g, '');
  if (clean.startsWith('.')) clean = `0${clean}`;
  const [whole, ...rest] = clean.split('.');
  const wholePart = whole.slice(0, 10);
  if (rest.length === 0) return wholePart;
  return `${wholePart}.${rest.join('').slice(0, 6)}`;
}

/** Return a plain positive decimal string, or null when the input is not valid. */
export function normalizeAmount(value: string): string | null {
  const raw = value.trim();
  if (!/^\d{1,15}(\.\d{1,6})?$/.test(raw)) return null;
  if (!(Number(raw) > 0)) return null;
  return raw.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

export function formatAmountInput(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1e12) return value.toFixed(0);
  const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return fixed === '0' ? '' : fixed;
}

/* ---------- Quotes ---------- */

export function estimateLiquidity({
  mode,
  pool,
  xrpAmount,
  emberAmount,
}: {
  mode: FarmMode;
  pool: FarmPoolView;
  xrpAmount: string;
  emberAmount: string;
}): LiquidityQuote | null {
  const x = pool.xrpReserve;
  const y = pool.tokenReserve;
  const totalLp = pool.totalLp;
  if (!(x > 0) || !(y > 0) || !(totalLp > 0)) return null;

  const dx = mode === 'xrp' || mode === 'both' ? Number(normalizeAmount(xrpAmount)) : 0;
  const dt = mode === 'ember' || mode === 'both' ? Number(normalizeAmount(emberAmount)) : 0;

  let minted = 0;
  let usedXrp = dx;
  let usedToken = dt;

  if (mode === 'both') {
    if (!(dx > 0) || !(dt > 0)) return null;
    const share = Math.min(dx / x, dt / y);
    if (!(share > 0)) return null;
    minted = totalLp * share;
    usedXrp = x * share;
    usedToken = y * share;
  } else if (mode === 'xrp') {
    if (!(dx > 0)) return null;
    const feeDiscount = 1 - Math.min(pool.tradingFeePercent, 5) / 100;
    minted = totalLp * (Math.sqrt(1 + dx / x) - 1) * feeDiscount;
  } else {
    if (!(dt > 0)) return null;
    const feeDiscount = 1 - Math.min(pool.tradingFeePercent, 5) / 100;
    minted = totalLp * (Math.sqrt(1 + dt / y) - 1) * feeDiscount;
  }

  if (!Number.isFinite(minted) || minted <= 0) return null;
  return {
    lpOut: minted,
    poolSharePercent: totalLp > 0 ? (minted / (totalLp + minted)) * 100 : 0,
    usedXrp,
    usedToken,
  };
}

/* ---------- API ---------- */

export async function fetchFarmPools(): Promise<FarmPoolSummary[]> {
  const result = await apiGet<{ farms: FarmPoolSummary[] }>('/api/farm/pools');
  return result.farms;
}

export function fetchFarmStatus(
  poolId: string,
  network: NetworkKey,
  address?: string | null,
): Promise<FarmView> {
  const query = new URLSearchParams({ network });
  if (address) query.set('address', address);
  return apiGet<FarmView>(`/api/farm/${encodeURIComponent(poolId)}?${query.toString()}`);
}

export async function registerForFarm({
  connection,
  network,
  origin,
  poolId,
}: {
  connection: WalletConnection;
  network: NetworkKey;
  origin: string;
  poolId: string;
}): Promise<FarmView> {
  const session = await signInWithWallet({ connection, network, purpose: 'farm', origin });
  return apiPost<FarmView>(
    `/api/farm/${encodeURIComponent(poolId)}/register`,
    { network },
    session.token,
  );
}

export async function claimFarmRewards({
  connection,
  network,
  origin,
  poolId,
}: {
  connection: WalletConnection;
  network: NetworkKey;
  origin: string;
  poolId: string;
}): Promise<{ claim: FarmClaim; ticker: string }> {
  const session = await signInWithWallet({ connection, network, purpose: 'farm', origin });
  return apiPost<{ claim: FarmClaim; ticker: string }>(
    `/api/farm/${encodeURIComponent(poolId)}/claim`,
    { network },
    session.token,
  );
}

/* ---------- Wallet transactions ---------- */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function submitLocalTransaction({
  network,
  wallet,
  tx,
}: {
  network: NetworkKey;
  wallet: Wallet;
  tx: Record<string, unknown>;
}): Promise<string> {
  const client = new Client(getNetwork(network).wss);
  await client.connect();
  try {
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) await sleep(1500 * attempt);
      try {
        const prepared = (await client.autofill({
          ...tx,
          Account: wallet.address,
        } as unknown as SubmittableTransaction)) as unknown as Record<string, unknown>;
        if (prepared.Fee != null) prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
        if (prepared.LastLedgerSequence != null) {
          prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
        }
        const signed = wallet.sign(prepared as unknown as SubmittableTransaction);
        const response = (await client.submitAndWait(signed.tx_blob, { failHard: true })) as unknown as {
          result?: {
            hash?: string;
            meta?: { TransactionResult?: string };
            engine_result?: string;
            engine_result_message?: string;
          };
        };
        const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
        if (code !== 'tesSUCCESS') {
          throw new Error(
            `Transaction failed on-ledger with ${code ?? 'an unknown error'}${
              response.result?.engine_result_message ? `: ${response.result.engine_result_message}` : ''
            }.`,
          );
        }
        return response.result?.hash ?? signed.hash;
      } catch (error) {
        lastError = error;
        const message = String((error as { message?: unknown })?.message ?? error);
        const retryable =
          /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
            message,
          );
        if (!retryable || attempt === maxAttempts - 1) throw error;
      }
    }
    throw lastError;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore disconnect errors */
    }
  }
}

export async function addLiquidity({
  connection,
  network,
  pool,
  mode,
  xrpAmount,
  emberAmount,
}: {
  connection: WalletConnection;
  network: NetworkKey;
  pool: FarmPoolView;
  mode: FarmMode;
  xrpAmount: string;
  emberAmount: string;
}): Promise<string> {
  if (connection.network !== network) {
    throw new Error(`Switch your wallet to ${getNetwork(network).label} first.`);
  }
  if (pool.network !== network) throw new Error('This pool is on a different network.');

  const tx: Record<string, unknown> = {
    TransactionType: 'AMMDeposit',
    Asset: { currency: 'XRP' },
    Asset2: { currency: pool.currencyCode, issuer: pool.issuer },
    Flags: mode === 'both' ? AMM_DEPOSIT_TWO : AMM_DEPOSIT_SINGLE,
  };

  const usesXrp = mode === 'xrp' || mode === 'both';
  const usesEmber = mode === 'ember' || mode === 'both';

  if (usesXrp) {
    const drops = parseXrpToDrops(xrpAmount);
    if (drops === null || drops <= 0n) throw new Error('Enter an XRP amount greater than zero.');
    tx.Amount = drops.toString();
  }

  if (usesEmber) {
    const value = normalizeAmount(emberAmount);
    if (!value) throw new Error('Enter an EMBER amount greater than zero.');
    const issued = { currency: pool.currencyCode, issuer: pool.issuer, value };
    if (mode === 'ember') tx.Amount = issued;
    else tx.Amount2 = issued;
  }

  return submitLocalTransaction({ network, wallet: connection.wallet, tx });
}

export async function addEmberTrustLine({
  connection,
  network,
  pool,
}: {
  connection: WalletConnection;
  network: NetworkKey;
  pool: FarmPoolView;
}): Promise<string> {
  if (connection.network !== network) {
    throw new Error(`Switch your wallet to ${getNetwork(network).label} first.`);
  }
  const tx = {
    TransactionType: 'TrustSet',
    LimitAmount: {
      currency: pool.currencyCode,
      issuer: pool.issuer,
      value: pool.tokenTrustLimit,
    },
  };
  return submitLocalTransaction({ network, wallet: connection.wallet, tx });
}

export function describeFarmError(error: unknown): string {
  if (error && typeof error === 'object') {
    const maybe = error as {
      message?: unknown;
      data?: { engine_result_message?: unknown; error_message?: unknown; message?: unknown };
    };
    if (maybe.data?.engine_result_message) return String(maybe.data.engine_result_message);
    if (maybe.data?.error_message) return String(maybe.data.error_message);
    if (maybe.data?.message) return String(maybe.data.message);
    if (maybe.message) return String(maybe.message);
  }
  return 'The wallet or ledger rejected this request.';
}
