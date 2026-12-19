/**
 * Ember trading.
 *
 * Buy and sell tokens against the token's XRP AMM pool from the user's bot
 * wallet. Every token gets its own default buy and sell slippage, set from the
 * pool liquidity at launch and saved on the token row.
 */
import crypto from 'node:crypto';
import { Client } from 'xrpl';
import { DEV_TRADE_FEE_PERCENT, NETWORK_MAP, dropsToXrpString, isNetwork } from './config.mjs';
import { insertDevEarning } from './db.mjs';

export const DEFAULT_BUY_SLIPPAGE_PERCENT = 5;
export const DEFAULT_SELL_SLIPPAGE_PERCENT = 5;
export const MIN_BUY_XRP = '0.01';
export const MAX_BUY_XRP = '100000';

// tfSell (sell all TakerGets) + tfImmediateOrCancel (no resting offer).
const FLAGS_SELL_IOC = 0x00080000 | 0x00020000;
const TRUST_LIMIT = '1000000000000000';
const FEE_BUFFER_DROPS = 250_000n;
// 0.5% = 500 units where 100000 units = 100%.
const DEV_FEE_UNITS = BigInt(Math.round(DEV_TRADE_FEE_PERCENT * 1000));

/** The developer fee in drops for a trade with this XRP value. Rounds down to a whole drop. */
export function devFeeDropsFor(drops) {
  const value = BigInt(drops);
  if (value <= 0n || DEV_FEE_UNITS <= 0n) return 0n;
  return (value * DEV_FEE_UNITS) / 100_000n;
}

function recordDevEarning({ network, token, traderTelegramUserId, traderAddress, side, tradeXrpDrops, feeDrops, txHash }) {
  try {
    insertDevEarning({
      id: crypto.randomUUID(),
      network,
      tokenId: token.id ?? null,
      issuer: token.issuer,
      ticker: token.ticker,
      owner: token.owner,
      traderTelegramUserId: traderTelegramUserId ?? null,
      traderAddress,
      side,
      tradeXrpDrops,
      feeDrops,
      txHash,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[trade] could not save dev earning:', error?.message ?? error);
  }
}

/** Auto slippage percent for a token, based on its pool liquidity in XRP. */
export function autoSlippagePercent(liquidityXrp) {
  const xrp = Number(liquidityXrp);
  let pct;
  if (!Number.isFinite(xrp)) pct = DEFAULT_BUY_SLIPPAGE_PERCENT;
  else if (xrp < 20) pct = 10;
  else if (xrp < 100) pct = 7;
  else if (xrp < 500) pct = 5;
  else pct = 3;
  return {
    buy: Number.isFinite(xrp) ? pct : DEFAULT_BUY_SLIPPAGE_PERCENT,
    sell: Number.isFinite(xrp) ? pct : DEFAULT_SELL_SLIPPAGE_PERCENT,
  };
}

/** The buy and sell slippage set on the token, with the auto value as a fallback. */
export function resolveSlippage(token) {
  const auto = autoSlippagePercent(token?.liquidityXrp);
  const buy = Number(token?.buySlippage);
  const sell = Number(token?.sellSlippage);
  return {
    buy: Number.isFinite(buy) && buy > 0 && buy <= 50 ? buy : auto.buy,
    sell: Number.isFinite(sell) && sell > 0 && sell <= 50 ? sell : auto.sell,
  };
}

export function xrpToDrops(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

function floorDecimals(value, decimals = 6) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const f = 10 ** decimals;
  return Math.floor(value * f) / f;
}

/** A positive token value as a plain decimal string that XRPL accepts. */
function issuedValue(value) {
  const floored = floorDecimals(value, 6);
  if (floored <= 0) throw new Error('The trade amount is too small.');
  return floored.toFixed(6).replace(/\.?0+$/, '');
}

async function withClient(network, action) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  const client = new Client(NETWORK_MAP[network].wss);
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

async function accountInfo(client, address) {
  try {
    const response = await client.request({
      command: 'account_info',
      account: address,
      ledger_index: 'validated',
    });
    return response.result?.account_data ?? null;
  } catch (error) {
    const code = error?.data?.error ?? error?.message ?? '';
    if (/actNotFound/i.test(String(code))) return null;
    throw error;
  }
}

async function readReserves(client) {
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

async function readTokenLine(client, address, token) {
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
    const code = error?.data?.error ?? error?.message ?? '';
    if (/actNotFound/i.test(String(code))) return null;
    throw error;
  }
}

async function getAmm(client, token) {
  let response;
  try {
    response = await client.request({
      command: 'amm_info',
      asset: { currency: 'XRP' },
      asset2: { currency: token.currencyCode, issuer: token.issuer },
      ledger_index: 'validated',
    });
  } catch (error) {
    const code = error?.data?.error ?? error?.message ?? '';
    if (/actNotFound|ammNotFound/i.test(String(code))) {
      throw new Error('The XRP pool for this token was not found.');
    }
    throw error;
  }
  const amm = response.result?.amm;
  if (!amm) throw new Error('The XRP pool for this token was not found.');
  const xrpDrops = Number(amm.amount);
  const tokenReserve = Number(amm.amount2?.value);
  if (!Number.isFinite(xrpDrops) || !Number.isFinite(tokenReserve) || xrpDrops <= 0 || tokenReserve <= 0) {
    throw new Error('The XRP pool for this token has no liquidity.');
  }
  const feeRate = Math.min(0.01, Math.max(0, Number(amm.trading_fee ?? 0) / 100_000));
  return { xrpDrops, tokenReserve, feeRate };
}

/** Raw AMM summary for any token, including its on-chain trading fee. */
export async function ammSummary(network, token) {
  return withClient(network, async (client) => {
    let response;
    try {
      response = await client.request({
        command: 'amm_info',
        asset: { currency: 'XRP' },
        asset2: { currency: token.currencyCode, issuer: token.issuer },
        ledger_index: 'validated',
      });
    } catch (error) {
      const code = error?.data?.error ?? error?.message ?? '';
      if (/actNotFound|ammNotFound/i.test(String(code))) {
        throw new Error('The XRP pool for this token was not found.');
      }
      throw error;
    }
    const amm = response.result?.amm;
    if (!amm) throw new Error('The XRP pool for this token was not found.');
    const xrpDrops = Number(amm.amount);
    const tokenReserve = Number(amm.amount2?.value);
    if (!Number.isFinite(xrpDrops) || !Number.isFinite(tokenReserve) || xrpDrops <= 0 || tokenReserve <= 0) {
      throw new Error('The XRP pool for this token has no liquidity.');
    }
    return { xrpDrops, tokenReserve, tradingFee: Number(amm.trading_fee ?? 0) };
  });
}

/** Constant-product quote for buying tokens with XRP (before slippage). */
export function quoteBuy(amm, xrpDrops, slippagePercent) {
  const xIn = xrpDrops * (1 - amm.feeRate);
  const tokensOut = (amm.tokenReserve * xIn) / (amm.xrpDrops + xIn);
  return {
    expectedTokens: tokensOut,
    minTokens: tokensOut * (1 - slippagePercent / 100),
  };
}

/** Constant-product quote for selling tokens for XRP (before slippage). */
export function quoteSell(amm, tokenIn, slippagePercent) {
  const tIn = tokenIn * (1 - amm.feeRate);
  const xrpOut = (amm.xrpDrops * tIn) / (amm.tokenReserve + tIn);
  return {
    expectedDrops: xrpOut,
    minDrops: xrpOut * (1 - slippagePercent / 100),
  };
}

async function submit(client, wallet, tx) {
  const prepared = await client.autofill({ ...tx, Account: wallet.address });
  const signed = wallet.sign(prepared);
  let response;
  try {
    response = await client.submitAndWait(signed.tx_blob, { failHard: true });
  } catch (error) {
    const code = error?.data?.error ?? error?.data?.engine_result ?? '';
    const detail = error?.data?.engine_result_message ?? error?.message ?? 'unknown error';
    throw new Error(`Trade failed with ${code || 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
  }
  const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
  if (code !== 'tesSUCCESS') {
    const detail = response.result?.engine_result_message ?? '';
    throw new Error(`Trade failed with ${code ?? 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
  }
  return response.result?.hash ?? signed.hash;
}

/** Read the user's token and XRP position for one token. */
export async function tokenPosition({ network, address, token }) {
  return withClient(network, async (client) => {
    const info = await accountInfo(client, address);
    const balanceString = info ? await readTokenLine(client, address, token) : null;
    const tokenBalance = Math.max(0, Number(balanceString ?? '0'));
    let amm = null;
    try {
      amm = await getAmm(client, token);
    } catch {
      amm = null;
    }
    const spotXrp = amm && amm.tokenReserve > 0 ? amm.xrpDrops / 1_000_000 / amm.tokenReserve : null;
    return {
      exists: Boolean(info),
      xrpDrops: info ? BigInt(info.Balance ?? '0') : 0n,
      tokenBalance,
      tokenBalanceRaw: balanceString,
      estimatedXrp: spotXrp !== null ? tokenBalance * spotXrp : null,
      poolXrp: amm ? amm.xrpDrops / 1_000_000 : null,
      poolTokens: amm ? amm.tokenReserve : null,
      spotXrp,
    };
  });
}

/** Buy a token with XRP from the wallet. Uses the token's auto buy slippage and pays the dev fee. */
export async function buyToken({ network, wallet, token, xrpAmount, traderTelegramUserId }) {
  const raw = String(xrpAmount ?? '').trim().replace(/,/g, '');
  const drops = xrpToDrops(raw);
  if (!drops || drops <= 0n) throw new Error('Send a positive XRP amount.');
  const xrp = Number(raw);
  if (xrp < Number(MIN_BUY_XRP) || xrp > Number(MAX_BUY_XRP)) {
    throw new Error(`Buy amount must be from ${MIN_BUY_XRP} to ${MAX_BUY_XRP} XRP.`);
  }
  const slippage = resolveSlippage(token).buy;
  // The dev fee comes out of the XRP the buyer spends. Trading your own token has no fee.
  const devFeeDrops =
    wallet.address === token.owner || token?.source === 'external' || token?.owner === token?.issuer
      ? 0n
      : devFeeDropsFor(drops);
  const tradeDrops = drops - devFeeDrops;
  if (tradeDrops <= 0n) throw new Error('Buy amount is too small after the dev fee.');

  return withClient(network, async (client) => {
    const amm = await getAmm(client, token);
    const quote = quoteBuy(amm, Number(tradeDrops), slippage);
    const minTokensValue = issuedValue(quote.minTokens);

    let line = await readTokenLine(client, wallet.address, token);
    const needsTrustLine = line === null;
    if (needsTrustLine) {
      await submit(client, wallet, {
        TransactionType: 'TrustSet',
        LimitAmount: { currency: token.currencyCode, issuer: token.issuer, value: TRUST_LIMIT },
      });
      line = await readTokenLine(client, wallet.address, token);
    }

    const info = await accountInfo(client, wallet.address);
    if (!info) throw new Error('Your wallet has no XRP on this network yet.');
    const balance = BigInt(info.Balance ?? '0');
    const ownerCount = BigInt(info.OwnerCount ?? 0);
    const { base, inc } = await readReserves(client);
    const needed = base + (ownerCount + (needsTrustLine ? 1n : 0n)) * inc + drops + FEE_BUFFER_DROPS;
    if (balance < needed) {
      throw new Error(
        `You need at least ${dropsToXrpString(needed)} XRP in your wallet for this buy. It has ${dropsToXrpString(balance)} XRP.`,
      );
    }

    const before = Number(line ?? '0');
    const hash = await submit(client, wallet, {
      TransactionType: 'OfferCreate',
      TakerGets: tradeDrops.toString(),
      TakerPays: { currency: token.currencyCode, issuer: token.issuer, value: minTokensValue },
      Flags: FLAGS_SELL_IOC,
    });

    // Pay the developer their 0.5% fee for this trade.
    let devFeeTxHash = null;
    let devFeeError = null;
    if (devFeeDrops > 0n) {
      try {
        devFeeTxHash = await submit(client, wallet, {
          TransactionType: 'Payment',
          Destination: token.owner,
          Amount: devFeeDrops.toString(),
        });
        recordDevEarning({
          network,
          token,
          traderTelegramUserId,
          traderAddress: wallet.address,
          side: 'buy',
          tradeXrpDrops: tradeDrops.toString(),
          feeDrops: devFeeDrops.toString(),
          txHash: devFeeTxHash,
        });
      } catch (error) {
        devFeeError = error?.message ?? 'Dev fee payment failed.';
      }
    }

    const afterString = await readTokenLine(client, wallet.address, token);
    const after = Number(afterString ?? '0');
    const received = Math.max(0, after - before);
    const afterInfo = await accountInfo(client, wallet.address);
    return {
      ok: true,
      txHash: hash,
      xrpSpent: raw,
      tradeXrp: dropsToXrpString(tradeDrops),
      slippage,
      expectedTokens: quote.expectedTokens,
      minTokens: quote.minTokens,
      tokensReceived: received,
      tokenBalance: Math.max(0, after),
      xrpBalanceDrops: BigInt(afterInfo?.Balance ?? '0'),
      devFeePercent: DEV_TRADE_FEE_PERCENT,
      devFeeDrops: devFeeDrops.toString(),
      devFeeXrp: dropsToXrpString(devFeeDrops),
      devFeeTxHash,
      devFeeError,
      devWallet: token.owner,
    };
  });
}

/** Sell tokens for XRP from the wallet. amount is a token amount or "all". Pays the dev fee. */
export async function sellToken({ network, wallet, token, amount, traderTelegramUserId }) {
  const slippage = resolveSlippage(token).sell;

  return withClient(network, async (client) => {
    const line = await readTokenLine(client, wallet.address, token);
    const balance = Math.max(0, Number(line ?? '0'));
    if (balance <= 0) throw new Error(`You do not hold any ${token.ticker}.`);

    let sellAmount;
    if (String(amount).trim().toLowerCase() === 'all' || amount === null || amount === undefined) {
      sellAmount = balance;
    } else {
      sellAmount = Number(String(amount).trim().replace(/,/g, ''));
      if (!Number.isFinite(sellAmount) || sellAmount <= 0) throw new Error('Send a positive token amount.');
      if (sellAmount > balance * 1.000001) {
        throw new Error(`You only hold ${balance} ${token.ticker}.`);
      }
      sellAmount = Math.min(sellAmount, balance);
    }
    const tokenValue = issuedValue(sellAmount);

    const amm = await getAmm(client, token);
    const quote = quoteSell(amm, Number(tokenValue), slippage);
    const minDrops = BigInt(Math.max(1, Math.floor(quote.minDrops)));

    const info = await accountInfo(client, wallet.address);
    if (!info) throw new Error('Your wallet has no XRP on this network yet.');
    const beforeDrops = BigInt(info.Balance ?? '0');

    const hash = await submit(client, wallet, {
      TransactionType: 'OfferCreate',
      TakerGets: { currency: token.currencyCode, issuer: token.issuer, value: tokenValue },
      TakerPays: minDrops.toString(),
      Flags: FLAGS_SELL_IOC,
    });
    const afterOfferInfo = await accountInfo(client, wallet.address);
    const afterOfferDrops = BigInt(afterOfferInfo?.Balance ?? '0');
    const grossDrops = afterOfferDrops > beforeDrops ? afterOfferDrops - beforeDrops : 0n;

    // Pay the developer their 0.5% fee from the XRP this sale received.
    const devFeeDrops =
      wallet.address === token.owner || token?.source === 'external' || token?.owner === token?.issuer
        ? 0n
        : devFeeDropsFor(grossDrops);
    let devFeeTxHash = null;
    let devFeeError = null;
    if (devFeeDrops > 0n) {
      try {
        devFeeTxHash = await submit(client, wallet, {
          TransactionType: 'Payment',
          Destination: token.owner,
          Amount: devFeeDrops.toString(),
        });
        recordDevEarning({
          network,
          token,
          traderTelegramUserId,
          traderAddress: wallet.address,
          side: 'sell',
          tradeXrpDrops: grossDrops.toString(),
          feeDrops: devFeeDrops.toString(),
          txHash: devFeeTxHash,
        });
      } catch (error) {
        devFeeError = error?.message ?? 'Dev fee payment failed.';
      }
    }
    const netDrops = grossDrops > devFeeDrops ? grossDrops - devFeeDrops : 0n;

    const afterString = await readTokenLine(client, wallet.address, token);
    const afterInfo = await accountInfo(client, wallet.address);
    return {
      ok: true,
      txHash: hash,
      slippage,
      soldTokens: Number(tokenValue),
      expectedXrpDrops: quote.expectedDrops,
      minXrpDrops: minDrops,
      grossXrpDrops: grossDrops,
      xrpReceivedDrops: netDrops,
      tokenBalance: Math.max(0, Number(afterString ?? '0')),
      xrpBalanceDrops: BigInt(afterInfo?.Balance ?? '0'),
      devFeePercent: DEV_TRADE_FEE_PERCENT,
      devFeeDrops: devFeeDrops.toString(),
      devFeeXrp: dropsToXrpString(devFeeDrops),
      devFeeTxHash,
      devFeeError,
      devWallet: token.owner,
    };
  });
}
