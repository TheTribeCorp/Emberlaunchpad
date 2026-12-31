/**
 * xrpl.to market data proxy for the website.
 *
 * The website reads token lists (hot, trending, new, all), token details,
 * OHLC candles, recent trades and token thumbnails from the public xrpl.to
 * API. Responses are cached in memory so the anonymous rate limit is not hit
 * by every page view. Set XRPL_TO_API_KEY to use a key and raise the limits.
 *
 * xrpl.to asks for a visible link to https://xrpl.to where its data is shown.
 */
import crypto from 'node:crypto';

const BASE = (process.env.XRPLTO_API_URL ?? 'https://api.xrpl.to/v1').replace(/\/+$/, '');
const API_KEY = (process.env.XRPL_TO_API_KEY ?? '').trim();
const ATTRIBUTION = 'Data by xrpl.to';

const CATEGORIES = new Set(['hot', 'trending', 'new', 'all']);
const RANGES = new Set(['1D', '5D', '7D', '1M', '3M', '1Y', '5Y', 'ALL']);
const INTERVALS = new Set(['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w']);
const CURRENCIES = new Set(['XRP', 'USD', 'EUR', 'JPY', 'CNH']);

const TTL = {
  list: 60_000,
  detail: 60_000,
  ohlc: 60_000,
  history: 30_000,
  thumb: 24 * 60 * 60 * 1000,
};

const cache = new Map();
const inflight = new Map();

export function tokenMd5(issuer, currency) {
  return crypto.createHash('md5').update(`${issuer}_${currency}`).digest('hex');
}

function cleanNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function cached(key, ttl, loader) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < ttl) return Promise.resolve(hit.value);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    try {
      const value = await loader();
      cache.set(key, { at: Date.now(), value });
      return value;
    } catch (error) {
      // Keep showing the last good answer when xrpl.to is busy.
      if (hit) return hit.value;
      throw error;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, job);
  return job;
}

async function xrplToFetch(path, { raw = false } = {}) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const headers = { Accept: 'application/json' };
      if (API_KEY) headers['X-Api-Key'] = API_KEY;
      const response = await fetch(`${BASE}${path}`, { headers, signal: controller.signal });
      if (raw) {
        if (!response.ok) throw new Error(`xrpl.to returned HTTP ${response.status}.`);
        return {
          type: response.headers.get('content-type') ?? 'application/octet-stream',
          buffer: Buffer.from(await response.arrayBuffer()),
        };
      }
      const json = await response.json().catch(() => null);
      if (response.ok && json && json.success !== false) return json;
      const reason = json?.error ?? `HTTP ${response.status}`;
      lastError = new Error(`xrpl.to: ${reason}`);
      const rateLimited = response.status === 429 || /rate limit/i.test(String(reason));
      if (rateLimited && attempt === 0) {
        const retryAfter = Number(json?.retryAfter ?? response.headers.get('retry-after') ?? 2);
        await new Promise((resolve) => setTimeout(resolve, Math.min(5000, Math.max(1000, retryAfter * 1000))));
        continue;
      }
      throw lastError;
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error('xrpl.to request failed.');
}

function normalizeToken(t) {
  return {
    md5: String(t.md5 ?? t._id ?? ''),
    issuer: String(t.issuer ?? ''),
    currency: String(t.currency ?? ''),
    slug: String(t.slug ?? ''),
    name: String(t.user || t.name || ''),
    ticker: String(t.name || t.ticker || '').toUpperCase(),
    priceXrp: cleanNumber(t.exch),
    priceUsd: cleanNumber(t.usd),
    change5m: cleanNumber(t.pro5m),
    change1h: cleanNumber(t.pro1h),
    change24h: cleanNumber(t.pro24h),
    change7d: cleanNumber(t.pro7d),
    volume24hXrp: cleanNumber(t.vol24hxrp),
    marketcap: cleanNumber(t.marketcap),
    holders: cleanNumber(t.holders),
    tvl: cleanNumber(t.tvl),
    createdAt: Number.isFinite(Number(t.dateon)) && Number(t.dateon) > 0 ? new Date(Number(t.dateon)).toISOString() : null,
    // xrpl.to image endpoints need an API key. Without a key the site draws initials.
    logoUrl: t.md5 && API_KEY ? `/api/xrplto/thumb/${t.md5}?w=128` : null,
    verified: Boolean(t.verified),
    tags: Array.isArray(t.tags) ? t.tags.slice(0, 6) : [],
  };
}

function normalizeDetail(t) {
  const social = t.social && typeof t.social === 'object' ? t.social : {};
  const handle = (value) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    return value.trim().replace(/^@/, '');
  };
  const tg = handle(social.telegram);
  const tw = handle(social.twitter);
  return {
    ...normalizeToken(t),
    description: String(t.description ?? ''),
    supply: t.supply != null ? String(t.supply) : null,
    mintSupply: t.mintSupply != null ? String(t.mintSupply) : null,
    creator: t.creator ? String(t.creator) : null,
    creatorHoldingPercent: cleanNumber(t.creatorHoldingPercent),
    ammAccount: t.AMM ? String(t.AMM) : null,
    ammCreator: t.ammCreator ? String(t.ammCreator) : null,
    ammXrp: cleanNumber(t.ammRealXrp),
    ammLockedPercent: cleanNumber(t.ammLockedPercent),
    lpBurnedPercent: cleanNumber(t.lpBurnedPercent),
    tradingFee: cleanNumber(t.tradingFee),
    top10Percent: cleanNumber(t.top10),
    origin: t.origin ? String(t.origin) : null,
    tokenType: t.tokenType ? String(t.tokenType) : null,
    website: typeof social.website === 'string' && /^https?:\/\//i.test(social.website) ? social.website : null,
    twitter: tw ? `https://x.com/${tw}` : null,
    telegram: tg ? `https://t.me/${tg}` : null,
  };
}

const LISTS = {
  hot: { sort: 'volume', order: 'desc' },
  trending: { sort: 'trending', order: 'desc' },
  new: { show_new: 'true' },
  all: { sort: 'marketcap', order: 'desc' },
};

export async function listTokens(category, limit = 48) {
  if (!CATEGORIES.has(category)) throw new Error('Unknown category.');
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 48));
  const params = new URLSearchParams({
    limit: String(safeLimit),
    lightweight: 'true',
    skip_metrics: 'true',
    ...LISTS[category],
  });
  const key = `list:${category}:${safeLimit}`;
  return cached(key, TTL.list, async () => {
    const json = await xrplToFetch(`/tokens?${params.toString()}`);
    return {
      category,
      total: cleanNumber(json.total) ?? 0,
      updatedAt: new Date().toISOString(),
      tokens: (Array.isArray(json.tokens) ? json.tokens : []).map(normalizeToken).filter((t) => t.md5 && t.issuer),
      attribution: ATTRIBUTION,
    };
  });
}

const ID_PATTERN = /^[A-Za-z0-9_.\-]{1,80}$/;

export async function getTokenDetail(id) {
  if (!ID_PATTERN.test(id)) throw new Error('Invalid token id.');
  return cached(`token:${id}`, TTL.detail, async () => {
    const json = await xrplToFetch(`/token/${encodeURIComponent(id)}?desc=yes`);
    if (!json.token) throw new Error('Token not found on xrpl.to.');
    return { token: normalizeDetail(json.token), attribution: ATTRIBUTION };
  });
}

export async function getOhlc(id, { range = '1D', interval, vsCurrency = 'XRP' } = {}) {
  if (!ID_PATTERN.test(id)) throw new Error('Invalid token id.');
  const safeRange = RANGES.has(String(range).toUpperCase()) ? String(range).toUpperCase() : '1D';
  const safeCurrency = CURRENCIES.has(String(vsCurrency).toUpperCase()) ? String(vsCurrency).toUpperCase() : 'XRP';
  const safeInterval = interval && INTERVALS.has(String(interval)) ? String(interval) : '';
  const params = new URLSearchParams({ range: safeRange, vs_currency: safeCurrency });
  if (safeInterval) params.set('interval', safeInterval);
  const key = `ohlc:${id}:${safeRange}:${safeInterval}:${safeCurrency}`;
  return cached(key, TTL.ohlc, async () => {
    const json = await xrplToFetch(`/ohlc/${encodeURIComponent(id)}?${params.toString()}`);
    const candles = (Array.isArray(json.ohlc) ? json.ohlc : [])
      .filter((row) => Array.isArray(row) && row.length >= 5)
      .map((row) => [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4]), Number(row[5] ?? 0)])
      .filter((row) => row.every((value) => Number.isFinite(value)));
    return {
      id,
      range: safeRange,
      interval: json.interval ?? safeInterval,
      resolution: cleanNumber(json.resolution),
      vsCurrency: safeCurrency,
      candles,
      attribution: ATTRIBUTION,
    };
  });
}

export async function getHistory(md5, limit = 25) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
  return cached(`history:${md5}:${safeLimit}`, TTL.history, async () => {
    const params = new URLSearchParams({ md5, limit: String(safeLimit), type: 'trades', direction: 'desc' });
    const json = await xrplToFetch(`/history?${params.toString()}`);
    const trades = (Array.isArray(json.data) ? json.data : []).map((trade) => {
      const paid = trade.paid ?? {};
      const got = trade.got ?? {};
      const paidXrp = paid.currency === 'XRP';
      return {
        hash: String(trade.hash ?? ''),
        account: String(trade.taker ?? ''),
        side: paidXrp ? 'buy' : 'sell',
        price: cleanNumber(trade.price),
        xrp: cleanNumber(paidXrp ? paid.value : got.value),
        tokens: cleanNumber(paidXrp ? got.value : paid.value),
        time: Number.isFinite(Number(trade.time)) ? new Date(Number(trade.time)).toISOString() : null,
        isAmm: Boolean(trade.isAMM),
      };
    });
    return { md5, trades, attribution: ATTRIBUTION };
  });
}

export async function getThumb(md5, width = 128) {
  if (!/^[a-f0-9]{32}$/i.test(md5)) throw new Error('Invalid thumbnail id.');
  const w = [32, 64, 96, 128].includes(Number(width)) ? Number(width) : 128;
  return cached(`thumb:${md5}:${w}`, TTL.thumb, () => xrplToFetch(`/thumb/${md5}?w=${w}`, { raw: true }));
}

export { ATTRIBUTION };
