import { Client, isValidClassicAddress, type Wallet } from 'xrpl';
import feesJson from '../../shared/fees.json';
import { getNetwork } from './networks';
import type { NetworkKey } from './types';

/**
 * Browser trading against a token's XRP AMM pool.
 *
 * The connected wallet signs every transaction in this tab. The flow matches
 * the Telegram bot trade flow: TrustSet when needed, an immediate-or-cancel
 * OfferCreate against the AMM, and a 0.5% developer fee paid to the token
 * owner in XRP. Trading your own token has no fee.
 */

export const DEFAULT_SLIPPAGE_PERCENT = 5;
export const DEV_TRADE_FEE_PERCENT = Number(feesJson.devTradeFeePercent ?? 0.5);
export const MIN_BUY_XRP = 0.01;
export const MAX_BUY_XRP = 100_000;

// tfSell (sell all TakerGets) + tfImmediateOrCancel (no resting offer).
const FLAGS_SELL_IOC = 0x00080000 | 0x00020000;
const TRUST_LIMIT = '1000000000000000';
const FEE_BUFFER_DROPS = 250_000n;

export interface TradeToken {
  issuer: string;
  currencyCode: string;
  ticker: string;
  owner: string;
  source: string;
}

export interface PoolState {
  xrpDrops: number;
  tokenReserve: number;
  feeRate: number;
}

export interface BuyResult {
  txHash: string;
  xrpSpent: string;
  tradeXrp: string;
  tokensReceived: number;
  expectedTokens: number;
  minTokens: number;
  tokenBalance: number;
  devFeeXrp: string;
  devFeeTxHash: string | null;
  devFeeError: string | null;
}

export interface SellResult {
  txHash: string;
  soldTokens: number;
  xrpReceived: string;
  expectedXrp: number;
  minXrp: number;
  tokenBalance: number;
  devFeeXrp: string;
  devFeeTxHash: string | null;
  devFeeError: string | null;
}

export function xrpToDrops(value: string): bigint | null {
  const raw = String(value ?? '').trim().replace(/,/g, '');
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export function dropsToXrpText(drops: bigint): string {
  const value = BigInt(drops);
  const whole = value / 1_000_000n;
  const frac = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** The developer fee in drops for a trade with this XRP value. */
export function devFeeDropsFor(drops: bigint): bigint {
  if (drops <= 0n || DEV_TRADE_FEE_PERCENT <= 0) return 0n;
  const units = BigInt(Math.round(DEV_TRADE_FEE_PERCENT * 1000));
  return (drops * units) / 100_000n;
}

export function devFeeApplies(walletAddress: string, token: TradeToken): boolean {
  return !(
    walletAddress === token.owner ||
    token.source === 'external' ||
    token.owner === token.issuer
  );
}

/** Constant-product quote for buying tokens with XRP (before slippage). */
export function quoteBuy(pool: PoolState, xrpDrops: number, slippagePercent: number) {
  const xIn = xrpDrops * (1 - pool.feeRate);
  const expectedTokens = (pool.tokenReserve * xIn) / (pool.xrpDrops + xIn);
  return {
    expectedTokens,
    minTokens: expectedTokens * (1 - slippagePercent / 100),
    priceImpact: xrpDrops > 0 ? xIn / (pool.xrpDrops + xIn) : 0,
  };
}

/** Constant-product quote for selling tokens for XRP (before slippage). */
export function quoteSell(pool: PoolState, tokenIn: number, slippagePercent: number) {
  const tIn = tokenIn * (1 - pool.feeRate);
  const expectedDrops = (pool.xrpDrops * tIn) / (pool.tokenReserve + tIn);
  return {
    expectedDrops,
    minDrops: expectedDrops * (1 - slippagePercent / 100),
    priceImpact: tokenIn > 0 ? tIn / (pool.tokenReserve + tIn) : 0,
  };
}

function floorDecimals(value: number, decimals = 6): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const f = 10 ** decimals;
  return Math.floor(value * f) / f;
}

/** A positive token value as a plain decimal string that XRPL accepts. */
function issuedValue(value: number): string {
  const floored = floorDecimals(value, 6);
  if (floored <= 0) throw new Error('The trade amount is too small.');
  return floored.toFixed(6).replace(/\.?0+$/, '');
}

async function withClient<T>(network: NetworkKey, action: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(getNetwork(network).wss);
  await client.connect();
  try {
    return await action(client);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

async function accountInfo(client: Client, address: string) {
  try {
    const response = await client.request({
      command: 'account_info',
      account: address,
      ledger_index: 'validated',
    });
    return response.result?.account_data ?? null;
  } catch (error) {
    const code = (error as { data?: { error?: string }; message?: string })?.data?.error ?? (error as Error)?.message ?? '';
    if (/actNotFound/i.test(String(code))) return null;
    throw error;
  }
}

async function readReserves(client: Client) {
  let base = 1_000_000n;
  let inc = 200_000n;
  try {
    const response = await client.request({ command: 'server_state' });
    const ledger = response.result?.state?.validated_ledger;
    if (ledger?.reserve_base) base = BigInt(ledger.reserve_base);
    if (ledger?.reserve_inc) inc = BigInt(ledger.reserve_inc);
  } catch {
    /* use default reserves */
  }
  return { base, inc };
}

async function readTokenLine(client: Client, address: string, token: TradeToken): Promise<string | null> {
  try {
    const response = await client.request({
      command: 'account_lines',
      account: address,
      peer: token.issuer,
      ledger_index: 'validated',
    });
    const line = (response.result?.lines ?? []).find(
      (item) => item.currency === token.currencyCode && item.account === token.issuer,
    );
    return line ? String(line.balance) : null;
  } catch (error) {
    const code = (error as { data?: { error?: string }; message?: string })?.data?.error ?? (error as Error)?.message ?? '';
    if (/actNotFound/i.test(String(code))) return null;
    throw error;
  }
}

async function getAmm(client: Client, token: TradeToken): Promise<PoolState> {
  let response;
  try {
    response = await client.request({
      command: 'amm_info',
      asset: { currency: 'XRP' },
      asset2: { currency: token.currencyCode, issuer: token.issuer },
      ledger_index: 'validated',
    });
  } catch (error) {
    const code = (error as { data?: { error?: string }; message?: string })?.data?.error ?? (error as Error)?.message ?? '';
    if (/actNotFound|ammNotFound/i.test(String(code))) {
      throw new Error('The XRP pool for this token was not found.');
    }
    throw error;
  }
  const amm = response.result?.amm;
  if (!amm) throw new Error('The XRP pool for this token was not found.');
  const xrpDrops = Number(amm.amount);
  const amount2 = amm.amount2 as unknown as { value?: string } | undefined;
  const tokenReserve = Number(amount2?.value);
  if (!Number.isFinite(xrpDrops) || !Number.isFinite(tokenReserve) || xrpDrops <= 0 || tokenReserve <= 0) {
    throw new Error('The XRP pool for this token has no liquidity.');
  }
  const feeRate = Math.min(0.01, Math.max(0, Number(amm.trading_fee ?? 0) / 100_000));
  return { xrpDrops, tokenReserve, feeRate };
}

type SubmitTx = Record<string, unknown>;

async function submit(client: Client, wallet: Wallet, tx: SubmitTx): Promise<string> {
  const prepared = await client.autofill({ ...tx, Account: wallet.address } as never);
  const signed = wallet.sign(prepared);
  let response;
  try {
    response = await client.submitAndWait(signed.tx_blob, { failHard: true });
  } catch (error) {
    const data = (error as { data?: { error?: string; engine_result?: string; engine_result_message?: string } })?.data;
    const code = data?.error ?? data?.engine_result ?? '';
    const detail = data?.engine_result_message ?? (error as Error)?.message ?? 'unknown error';
    throw new Error(`Trade failed with ${code || 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
  }
  const result = response.result as unknown as {
    hash?: string;
    engine_result?: string;
    engine_result_message?: string;
    meta?: { TransactionResult?: string } | string;
  };
  const metaResult = typeof result.meta === 'object' && result.meta ? result.meta.TransactionResult : undefined;
  const code = metaResult ?? result.engine_result;
  if (code !== 'tesSUCCESS') {
    const detail = result.engine_result_message ?? '';
    throw new Error(`Trade failed with ${code ?? 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
  }
  return result.hash ?? signed.hash;
}

function cleanTradeError(error: unknown): Error {
  const raw = error instanceof Error ? error.message : 'The trade failed. Try again.';
  // XRPL WebSocket errors can be long; keep the first clear line.
  const message = raw.split('\n')[0].trim();
  if (/Failed to fetch|WebSocket|disconnected|ECONN/i.test(message)) {
    return new Error('Could not reach the XRP Ledger. Check your connection and try again.');
  }
  if (/actNotFound|Account not found/i.test(message)) {
    return new Error('Your wallet has no XRP on this network yet. Add XRP to activate it, then try again.');
  }
  return new Error(message || 'The trade failed. Try again.');
}

export async function buyToken({
  network,
  wallet,
  token,
  xrpAmount,
  slippagePercent = DEFAULT_SLIPPAGE_PERCENT,
}: {
  network: NetworkKey;
  wallet: Wallet;
  token: TradeToken;
  xrpAmount: string;
  slippagePercent?: number;
}): Promise<BuyResult> {
  const raw = String(xrpAmount ?? '').trim().replace(/,/g, '');
  const drops = xrpToDrops(raw);
  if (!drops || drops <= 0n) throw new Error('Enter a positive XRP amount.');
  const xrp = Number(raw);
  if (xrp < MIN_BUY_XRP || xrp > MAX_BUY_XRP) {
    throw new Error(`Buy amount must be from ${MIN_BUY_XRP} to ${MAX_BUY_XRP} XRP.`);
  }
  if (!isValidClassicAddress(token.issuer)) throw new Error('This token address is not valid.');
  const devFeeDrops = devFeeApplies(wallet.address, token) ? devFeeDropsFor(drops) : 0n;
  const tradeDrops = drops - devFeeDrops;
  if (tradeDrops <= 0n) throw new Error('Buy amount is too small after the dev fee.');

  try {
    return await withClient(network, async (client) => {
      const amm = await getAmm(client, token);
      const quote = quoteBuy(amm, Number(tradeDrops), slippagePercent);
      const minTokensValue = issuedValue(quote.minTokens);

      const info = await accountInfo(client, wallet.address);
      if (!info) {
        throw new Error('Your wallet has no XRP on this network yet. Add XRP to activate it, then try again.');
      }

      let line = await readTokenLine(client, wallet.address, token);
      const needsTrustLine = line === null;
      if (needsTrustLine) {
        await submit(client, wallet, {
          TransactionType: 'TrustSet',
          LimitAmount: { currency: token.currencyCode, issuer: token.issuer, value: TRUST_LIMIT },
        });
        line = await readTokenLine(client, wallet.address, token);
      }

      const balance = BigInt(info.Balance ?? '0');
      const ownerCount = BigInt(info.OwnerCount ?? 0);
      const { base, inc } = await readReserves(client);
      const needed = base + (ownerCount + (needsTrustLine ? 1n : 0n)) * inc + drops + FEE_BUFFER_DROPS;
      if (balance < needed) {
        throw new Error(
          `You need at least ${dropsToXrpText(needed)} XRP in your wallet for this buy. It has ${dropsToXrpText(balance)} XRP.`,
        );
      }

      const before = Number(line ?? '0');
      const txHash = await submit(client, wallet, {
        TransactionType: 'OfferCreate',
        TakerGets: tradeDrops.toString(),
        TakerPays: { currency: token.currencyCode, issuer: token.issuer, value: minTokensValue },
        Flags: FLAGS_SELL_IOC,
      });

      let devFeeTxHash: string | null = null;
      let devFeeError: string | null = null;
      if (devFeeDrops > 0n) {
        try {
          devFeeTxHash = await submit(client, wallet, {
            TransactionType: 'Payment',
            Destination: token.owner,
            Amount: devFeeDrops.toString(),
          });
        } catch (error) {
          devFeeError = error instanceof Error ? error.message : 'Dev fee payment failed.';
        }
      }

      const after = Number((await readTokenLine(client, wallet.address, token)) ?? '0');
      return {
        txHash,
        xrpSpent: raw,
        tradeXrp: dropsToXrpText(tradeDrops),
        tokensReceived: Math.max(0, after - before),
        expectedTokens: quote.expectedTokens,
        minTokens: quote.minTokens,
        tokenBalance: Math.max(0, after),
        devFeeXrp: dropsToXrpText(devFeeDrops),
        devFeeTxHash,
        devFeeError,
      };
    });
  } catch (error) {
    throw cleanTradeError(error);
  }
}

export async function sellToken({
  network,
  wallet,
  token,
  amount,
  slippagePercent = DEFAULT_SLIPPAGE_PERCENT,
}: {
  network: NetworkKey;
  wallet: Wallet;
  token: TradeToken;
  amount: string | 'all';
  slippagePercent?: number;
}): Promise<SellResult> {
  if (!isValidClassicAddress(token.issuer)) throw new Error('This token address is not valid.');
  try {
    return await withClient(network, async (client) => {
      const line = await readTokenLine(client, wallet.address, token);
      const balance = Math.max(0, Number(line ?? '0'));
      if (balance <= 0) throw new Error(`You do not hold any ${token.ticker}.`);

      let sellAmount: number;
      if (String(amount).trim().toLowerCase() === 'all') {
        sellAmount = balance;
      } else {
        sellAmount = Number(String(amount).trim().replace(/,/g, ''));
        if (!Number.isFinite(sellAmount) || sellAmount <= 0) throw new Error('Enter a positive token amount.');
        if (sellAmount > balance * 1.000001) {
          throw new Error(`You only hold ${balance} ${token.ticker}.`);
        }
        sellAmount = Math.min(sellAmount, balance);
      }
      // Selling everything must use the exact on-chain balance.
      const tokenValue = String(amount).trim().toLowerCase() === 'all' ? String(balance) : issuedValue(sellAmount);

      const amm = await getAmm(client, token);
      const quote = quoteSell(amm, Number(tokenValue), slippagePercent);
      const minDrops = BigInt(Math.max(1, Math.floor(quote.minDrops)));

      const info = await accountInfo(client, wallet.address);
      if (!info) throw new Error('Your wallet has no XRP on this network yet.');
      const beforeDrops = BigInt(info.Balance ?? '0');

      const txHash = await submit(client, wallet, {
        TransactionType: 'OfferCreate',
        TakerGets: { currency: token.currencyCode, issuer: token.issuer, value: tokenValue },
        TakerPays: minDrops.toString(),
        Flags: FLAGS_SELL_IOC,
      });

      const afterOfferInfo = await accountInfo(client, wallet.address);
      const afterOfferDrops = BigInt(afterOfferInfo?.Balance ?? '0');
      const grossDrops = afterOfferDrops > beforeDrops ? afterOfferDrops - beforeDrops : 0n;
      const devFeeDrops = devFeeApplies(wallet.address, token) ? devFeeDropsFor(grossDrops) : 0n;

      let devFeeTxHash: string | null = null;
      let devFeeError: string | null = null;
      if (devFeeDrops > 0n) {
        try {
          devFeeTxHash = await submit(client, wallet, {
            TransactionType: 'Payment',
            Destination: token.owner,
            Amount: devFeeDrops.toString(),
          });
        } catch (error) {
          devFeeError = error instanceof Error ? error.message : 'Dev fee payment failed.';
        }
      }
      const netDrops = grossDrops > devFeeDrops ? grossDrops - devFeeDrops : 0n;
      const afterLine = await readTokenLine(client, wallet.address, token);

      return {
        txHash,
        soldTokens: Number(tokenValue),
        xrpReceived: dropsToXrpText(netDrops),
        expectedXrp: quote.expectedDrops / 1_000_000,
        minXrp: Number(minDrops) / 1_000_000,
        tokenBalance: Math.max(0, Number(afterLine ?? '0')),
        devFeeXrp: dropsToXrpText(devFeeDrops),
        devFeeTxHash,
        devFeeError,
      };
    });
  } catch (error) {
    throw cleanTradeError(error);
  }
}
