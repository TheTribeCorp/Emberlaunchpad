/**
 * Ember market data for the website.
 *
 * Reads each token's live XRP AMM pool from the ledger and keeps a small
 * price history in SQLite so the website can draw charts and 24h change.
 * One snapshot per token is saved at most every minute, and only when
 * someone asks for market data.
 */
import { Client } from 'xrpl';
import { NETWORK_MAP, dropsToXrpString, isNetwork } from './config.mjs';
import {
  getLatestPriceSnapshotTs,
  insertPriceSnapshot,
  listPriceSnapshots,
  listTokens,
  prunePriceSnapshots,
} from './db.mjs';

const CACHE_TTL_MS = 15_000;
const SNAPSHOT_INTERVAL_MS = 60_000;
const HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const KEEP_HISTORY_MS = 7 * 24 * 60 * 60 * 1000;
/** A 24h change is shown only after at least this much history exists. */
const MIN_CHANGE_WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_SPARK_POINTS = 48;

const marketCache = new Map();

// Extra public servers for when the main one is down or blocks the host.
const WS_FALLBACKS = {
  mainnet: ['wss://s1.ripple.com:51233', 'wss://s2.ripple.com:51233', 'wss://xrpl.ws'],
  testnet: ['wss://s.altnet.rippletest.net:51233', 'wss://testnet.xrpl-labs.com'],
  devnet: ['wss://s.devnet.rippletest.net:51233'],
};

async function withClient(network, action) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  const urls = [NETWORK_MAP[network].wss, ...(WS_FALLBACKS[network] ?? [])].filter(
    (url, index, list) => url && list.indexOf(url) === index,
  );
  let lastError = null;
  for (const url of urls) {
    const client = new Client(url);
    try {
      await client.connect();
      return await action(client);
    } catch (error) {
      lastError = error;
    } finally {
      try {
        await client.disconnect();
      } catch {
        /* ignore */
      }
    }
  }
  throw lastError ?? new Error('No XRPL WebSocket server is available.');
}

async function readAmm(client, token) {
  try {
    const response = await client.request({
      command: 'amm_info',
      asset: { currency: 'XRP' },
      asset2: { currency: token.currencyCode, issuer: token.issuer },
      ledger_index: 'validated',
    });
    const amm = response.result?.amm;
    if (!amm) return null;
    const xrpDrops = Number(amm.amount);
    const tokenReserve = Number(amm.amount2?.value);
    if (!Number.isFinite(xrpDrops) || !Number.isFinite(tokenReserve) || xrpDrops <= 0 || tokenReserve <= 0) {
      return null;
    }
    const tradingFee = Number(amm.trading_fee ?? 0);
    const feeRate = Math.min(0.01, Math.max(0, tradingFee / 100_000));
    return { xrpDrops, tokenReserve, tradingFee, feeRate };
  } catch (error) {
    const code = error?.data?.error ?? error?.message ?? '';
    if (/actNotFound|ammNotFound|entryNotFound/i.test(String(code))) return null;
    throw error;
  }
}

function downsample(values, maxPoints) {
  if (values.length <= maxPoints) return values;
  const out = [];
  const step = (values.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) out.push(values[Math.round(i * step)]);
  return out;
}

function recordSnapshots(network, entries, now) {
  try {
    for (const entry of entries) {
      if (entry.price === null) continue;
      const last = getLatestPriceSnapshotTs(network, entry.issuer);
      if (last !== null && now - last < SNAPSHOT_INTERVAL_MS) continue;
      insertPriceSnapshot({
        network,
        issuer: entry.issuer,
        ts: now,
        price: entry.price,
        liquidityDrops: entry.poolXrpDrops,
        tokenReserve: entry.poolTokens,
      });
    }
    prunePriceSnapshots(now - KEEP_HISTORY_MS);
  } catch (error) {
    console.error('[market] could not save price snapshot:', error?.message ?? error);
  }
}

function historyFor(network, issuer, price, now) {
  const rows = listPriceSnapshots(network, issuer, now - HISTORY_WINDOW_MS);
  const points = rows.map((row) => ({
    ts: Number(row.ts),
    price: Number(row.price),
  }));
  if (price !== null && (points.length === 0 || points[points.length - 1].price !== price)) {
    points.push({ ts: now, price });
  }
  const valid = points.filter((point) => Number.isFinite(point.price) && point.price > 0);
  let change24h = null;
  if (valid.length >= 2) {
    const first = valid[0];
    if (now - first.ts >= MIN_CHANGE_WINDOW_MS) {
      change24h = ((price ?? valid[valid.length - 1].price) - first.price) / first.price * 100;
    }
  }
  const spark = valid.length >= 2 ? downsample(valid.map((point) => point.price), MAX_SPARK_POINTS) : [];
  return { change24h, spark };
}

async function buildMarket(network) {
  const tokens = listTokens(network);
  const pools = await withClient(network, async (client) => {
    const results = await Promise.all(
      tokens.map(async (token) => {
        try {
          return await readAmm(client, token);
        } catch (error) {
          console.error(`[market] could not read pool for ${token.ticker}:`, error?.message ?? error);
          return null;
        }
      }),
    );
    return results;
  });

  const now = Date.now();
  const entries = tokens.map((token, index) => {
    const amm = pools[index];
    const price = amm ? amm.xrpDrops / 1_000_000 / amm.tokenReserve : null;
    return {
      network,
      issuer: token.issuer,
      ticker: token.ticker,
      name: token.name,
      logoUrl: token.logoUrl,
      currencyCode: token.currencyCode,
      owner: token.owner,
      source: token.source,
      createdAt: token.createdAt,
      price,
      liquidityXrp: amm ? amm.xrpDrops / 1_000_000 : null,
      poolXrpDrops: amm ? String(Math.round(amm.xrpDrops)) : null,
      poolTokens: amm ? String(amm.tokenReserve) : null,
      tradingFee: amm ? amm.tradingFee : null,
      feeRate: amm ? amm.feeRate : null,
      change24h: null,
      spark: [],
    };
  });

  recordSnapshots(network, entries, now);

  for (const entry of entries) {
    const history = historyFor(network, entry.issuer, entry.price, now);
    entry.change24h = history.change24h;
    entry.spark = history.spark;
  }

  entries.sort((a, b) => (b.liquidityXrp ?? 0) - (a.liquidityXrp ?? 0));
  return { updatedAt: new Date(now).toISOString(), tokens: entries };
}

/** Market data for one network, cached for a few seconds. */
export async function loadMarket(network, { fresh = false } = {}) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  const cached = marketCache.get(network);
  if (!fresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;
  const data = await buildMarket(network);
  marketCache.set(network, { at: Date.now(), data });
  return data;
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

async function accountLines(client, address) {
  try {
    const response = await client.request({
      command: 'account_lines',
      account: address,
      ledger_index: 'validated',
      limit: 400,
    });
    return response.result?.lines ?? [];
  } catch (error) {
    const code = error?.data?.error ?? error?.message ?? '';
    if (/actNotFound/i.test(String(code))) return [];
    throw error;
  }
}

/** XRP balance and all Ember token holdings for one address. */
export async function getPortfolio(network, address) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  const [market, account] = await Promise.all([
    loadMarket(network).catch(() => ({ tokens: [] })),
    withClient(network, async (client) => {
      const info = await accountInfo(client, address);
      const lines = info ? await accountLines(client, address) : [];
      return { info, lines };
    }),
  ]);

  const balances = new Map();
  for (const line of account.lines) {
    const balance = Number(line.balance);
    if (Number.isFinite(balance) && balance > 0) {
      balances.set(`${line.account}|${line.currency}`, balance);
    }
  }

  const prices = new Map(
    (market.tokens ?? []).filter((item) => item.price !== null).map((item) => [item.issuer, item]),
  );

  const holdings = [];
  for (const token of listTokens(network)) {
    const balance = balances.get(`${token.issuer}|${token.currencyCode}`);
    if (!balance) continue;
    const price = prices.get(token.issuer)?.price ?? null;
    holdings.push({
      issuer: token.issuer,
      ticker: token.ticker,
      name: token.name,
      logoUrl: token.logoUrl,
      currencyCode: token.currencyCode,
      balance: String(balance),
      price,
      valueXrp: price !== null ? balance * price : null,
    });
  }
  holdings.sort((a, b) => (b.valueXrp ?? 0) - (a.valueXrp ?? 0));

  const xrpDrops = account.info ? BigInt(account.info.Balance ?? '0') : 0n;
  const tokenValue = holdings.reduce((sum, item) => sum + (item.valueXrp ?? 0), 0);
  return {
    network,
    address,
    exists: Boolean(account.info),
    xrpBalance: dropsToXrpString(xrpDrops),
    xrpDrops: xrpDrops.toString(),
    ownerCount: Number(account.info?.OwnerCount ?? 0),
    holdings,
    totalValueXrp: tokenValue + Number(dropsToXrpString(xrpDrops)),
  };
}
