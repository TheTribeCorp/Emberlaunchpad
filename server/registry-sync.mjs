/**
 * Import tokens from the public Ember registry (the xrp-ledger.toml Worker)
 * into the local database.
 *
 * The Telegram bot sends every launch and every metadata edit to the Worker.
 * The website and API run on another host with its own SQLite file, so this
 * module fills that file from the registry. Token metadata comes from the
 * Worker, and the launch facts (supply split, pool, transaction hashes, dates)
 * are read from the XRP Ledger.
 */
import crypto from 'node:crypto';
import {
  BLACKHOLE_ADDRESS,
  FEES,
  LAUNCH_FEE_PERCENT,
  dropsToXrpString,
  isAddress,
  isNetwork,
  launchFeeDrops,
} from './config.mjs';
import { getToken, insertToken } from './db.mjs';
import { rpc } from './chain.mjs';

const REGISTRY_URL = (process.env.EMBER_REGISTRY_URL ?? 'https://toml.emberlaunchpad.workers.dev').replace(/\/+$/, '');
const SYNC_OFF = (process.env.EMBER_REGISTRY_SYNC ?? '').trim().toLowerCase() === 'off';
const SYNC_INTERVAL_MS = 5 * 60 * 1000;
const RIPPLE_EPOCH_MS = 946_684_800_000;

function rippleToIso(date) {
  const ms = (Number(date) + 946_684_800) * 1000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function fetchJson(url) {
  return JSON.parse(await fetchText(url));
}

/** Parse the tokens of the registry TOML file, keyed by "network:issuer". */
export function parseRegistryToml(text) {
  const out = new Map();
  let block = null;
  let current = null;
  const flush = () => {
    if (current?.issuer && current?.currency) {
      const network = current.network || 'mainnet';
      out.set(`${network}:${current.issuer}`, current);
    }
    current = null;
  };
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[\[([A-Z_.]+)\]\]$/.exec(line);
    if (header) {
      const name = header[1];
      if (name === 'ISSUERS') {
        flush();
        block = 'ISSUERS';
      } else if (name === 'TOKENS') {
        flush();
        block = 'TOKENS';
        current = { urls: [] };
      } else if (name === 'TOKENS.URLS') {
        block = 'TOKENS.URLS';
        if (current) current.urls.push({});
      } else {
        block = null;
      }
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    let value;
    try {
      value = JSON.parse(kv[2]);
    } catch {
      continue;
    }
    const key = kv[1];
    if (block === 'ISSUERS') {
      continue;
    } else if (block === 'TOKENS' && current) {
      if (key === 'network') current.network = value;
      else if (key === 'issuer') current.issuer = value;
      else if (key === 'currency') current.currency = value;
      else if (key === 'name') current.name = value;
      else if (key === 'desc') current.description = value;
      else if (key === 'icon') current.icon = value;
      else if (key === 'ticker') current.ticker = value;
    } else if (block === 'TOKENS.URLS' && current && current.urls.length) {
      current.urls[current.urls.length - 1][key] = value;
    }
  }
  flush();
  return out;
}

/** Every transaction that touched an account, oldest first. */
async function accountTxs(network, account, { minLedger, maxLedger, maxPages = 40 } = {}) {
  const all = [];
  let marker;
  for (let page = 0; page < maxPages; page += 1) {
    const params = {
      account,
      ledger_index_min: minLedger ?? -1,
      ledger_index_max: maxLedger ?? -1,
      limit: 100,
      binary: false,
    };
    if (marker) params.marker = marker;
    let result = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        result = await rpc(network, 'account_tx', [params]);
        break;
      } catch (error) {
        const wait = /retry in ~?(\d+)/i.exec(error?.message ?? '');
        if (!wait || attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(25_000, Number(wait[1]) + 500)));
      }
    }
    all.push(...(result?.transactions ?? []));
    marker = result?.marker;
    if (!marker) break;
  }
  return all
    .filter((entry) => entry.tx && entry.meta?.TransactionResult === 'tesSUCCESS')
    .sort((a, b) => Number(a.tx.ledger_index) - Number(b.tx.ledger_index));
}

function isIssuedAmount(amount, currency, issuer) {
  return (
    amount &&
    typeof amount === 'object' &&
    amount.currency === currency &&
    amount.issuer === issuer
  );
}

/** Build a full token record from the ledger for one registry token. */
async function buildTokenFromChain({ network, issuer, currency, ticker, name, description, logoUrl, website, twitter, telegram }) {
  const issuerTxs = await accountTxs(network, issuer);
  const found = {};
  let owner = null;
  let pool = null;

  for (const entry of issuerTxs) {
    const tx = entry.tx;
    const hash = tx.hash;
    if (!found.fundIssuer && tx.TransactionType === 'Payment' && tx.Destination === issuer && tx.Account !== issuer) {
      if (typeof tx.Amount === 'string' && BigInt(tx.Amount) > 200_000n) {
        found.fundIssuer = hash;
        owner = tx.Account;
      }
    }
    if (tx.Account === issuer) {
      if (!found.issuerRipple && tx.TransactionType === 'AccountSet' && Number(tx.SetFlag) === 8) found.issuerRipple = hash;
      if (!found.issuerLock && tx.TransactionType === 'AccountSet' && Number(tx.SetFlag) === 17) found.issuerLock = hash;
      if (!found.issuerDomain && tx.TransactionType === 'AccountSet' && typeof tx.Domain === 'string' && tx.Domain) found.issuerDomain = hash;
      if (!found.issuePool && tx.TransactionType === 'Payment' && isIssuedAmount(tx.Amount, currency, issuer) && tx.Destination !== owner) {
        found.issuePool = hash;
        pool = pool ?? tx.Destination;
      }
      if (!found.issueDev && owner && tx.TransactionType === 'Payment' && tx.Destination === owner && isIssuedAmount(tx.Amount, currency, issuer)) {
        found.issueDev = hash;
        found._devTokens = String(tx.Amount.value);
      }
      if (!found.lockIssuerKey && tx.TransactionType === 'SetRegularKey' && tx.RegularKey === BLACKHOLE_ADDRESS) found.lockIssuerKey = hash;
      if (!found.lockIssuerMaster && tx.TransactionType === 'AccountSet' && Number(tx.SetFlag) === 4) found.lockIssuerMaster = hash;
    }
    if (tx.TransactionType === 'TrustSet' && isIssuedAmount(tx.LimitAmount, currency, issuer)) {
      if (owner && tx.Account === owner) {
        if (!found.devTrust) found.devTrust = hash;
      } else if (tx.Account !== issuer) {
        if (!found.poolTrust) found.poolTrust = hash;
        pool = pool ?? tx.Account;
      }
    }
    if (!found.ammCreate && tx.TransactionType === 'AMMCreate' && isIssuedAmount(tx.Amount2, currency, issuer)) {
      found.ammCreate = hash;
      found._ammTx = tx;
      pool = pool ?? tx.Account;
    }
  }

  if (!pool) throw new Error('Pool account not found in the issuer history.');
  if (!found.ammCreate) {
    for (const entry of await accountTxs(network, pool, { maxPages: 10 })) {
      const tx = entry.tx;
      if (!found.fundPool && tx.TransactionType === 'Payment' && tx.Destination === pool && typeof tx.Amount === 'string' && BigInt(tx.Amount) > 200_000n) {
        found.fundPool = tx.hash;
        owner = owner ?? tx.Account;
      }
      if (!found.lockPoolKey && tx.Account === pool && tx.TransactionType === 'SetRegularKey' && tx.RegularKey === BLACKHOLE_ADDRESS) found.lockPoolKey = tx.hash;
      if (!found.lockPoolMaster && tx.Account === pool && tx.TransactionType === 'AccountSet' && Number(tx.SetFlag) === 4) found.lockPoolMaster = tx.hash;
      if (!found.ammCreate && tx.Account === pool && tx.TransactionType === 'AMMCreate' && isIssuedAmount(tx.Amount2, currency, issuer)) {
        found.ammCreate = tx.hash;
        found._ammTx = tx;
      }
    }
  } else {
    // The issuer history does not hold the pool's own lock transactions.
    for (const entry of await accountTxs(network, pool, { maxPages: 10 })) {
      const tx = entry.tx;
      if (!found.fundPool && tx.TransactionType === 'Payment' && tx.Destination === pool && typeof tx.Amount === 'string' && BigInt(tx.Amount) > 200_000n) found.fundPool = tx.hash;
      if (!found.lockPoolKey && tx.Account === pool && tx.TransactionType === 'SetRegularKey' && tx.RegularKey === BLACKHOLE_ADDRESS) found.lockPoolKey = tx.hash;
      if (!found.lockPoolMaster && tx.Account === pool && tx.TransactionType === 'AccountSet' && Number(tx.SetFlag) === 4) found.lockPoolMaster = tx.hash;
    }
  }

  const ammTx = found._ammTx;
  if (!ammTx) throw new Error('AMM pool creation not found.');
  if (!owner) throw new Error('Launcher wallet not found.');
  if (!found.fundPool) found.fundPool = undefined;

  // Find the launch fee payment from the owner in the launch ledger window.
  try {
    const ownerTxs = await accountTxs(network, owner, {
      minLedger: Number(ammTx.ledger_index) - 2000,
      maxLedger: Number(ammTx.ledger_index),
    });
    const feeAddress = typeof FEES.feeAddress === 'string' ? FEES.feeAddress.trim() : '';
    for (const entry of ownerTxs) {
      const tx = entry.tx;
      if (tx.TransactionType === 'Payment' && tx.Account === owner && typeof tx.Amount === 'string' && tx.Destination !== pool) {
        if (feeAddress && tx.Destination === feeAddress) {
          found.feePayment = tx.hash;
          found._feeDrops = tx.Amount;
          break;
        }
      }
    }
  } catch {
    /* the fee hash is optional */
  }

  const liquidityDrops = BigInt(ammTx.Amount);
  const liquidityXrp = dropsToXrpString(liquidityDrops);
  const poolTokens = Number(ammTx.Amount2.value);
  const devTokens = Number(found._devTokens ?? '0');
  const supply = poolTokens + devTokens;
  const devPercent = supply > 0 ? Math.round((devTokens / supply) * 10000) / 100 : 0;
  const feeDrops = BigInt(found._feeDrops ?? launchFeeDrops(liquidityDrops).toString());
  const feeAddress = typeof FEES.feeAddress === 'string' ? FEES.feeAddress.trim() : null;

  let lpTokenCurrency = '';
  let lpTokenIssuer = '';
  try {
    const amm = await rpc(network, 'amm_info', [
      {
        asset: { currency: 'XRP' },
        asset2: { currency, issuer },
        ledger_index: 'validated',
      },
    ]);
    lpTokenCurrency = amm?.amm?.lp_token?.currency ?? '';
    lpTokenIssuer = amm?.amm?.lp_token?.issuer ?? '';
  } catch {
    /* LP token fields are optional */
  }

  const txs = {};
  for (const key of [
    'fundIssuer',
    'fundPool',
    'feePayment',
    'issuerRipple',
    'issuerLock',
    'issuerDomain',
    'poolTrust',
    'devTrust',
    'issuePool',
    'issueDev',
    'ammCreate',
    'lockIssuerKey',
    'lockIssuerMaster',
    'lockPoolKey',
    'lockPoolMaster',
  ]) {
    if (found[key]) txs[key] = found[key];
  }

  const createdAt = rippleToIso(ammTx.date);
  return {
    id: crypto.randomUUID(),
    network,
    issuer,
    owner,
    pool,
    name,
    ticker,
    description: description ?? '',
    logoUrl: logoUrl ?? null,
    bannerUrl: null,
    website: website ?? null,
    twitter: twitter ?? null,
    telegram: telegram ?? null,
    supply: String(supply),
    liquidityXrp,
    devPercent,
    poolPercent: Math.round((100 - devPercent) * 100) / 100,
    tradingFee: Number(ammTx.TradingFee ?? 300),
    currencyCode: currency,
    lpTokenCurrency,
    lpTokenIssuer,
    txs,
    ammCreateHash: found.ammCreate,
    feePercent: LAUNCH_FEE_PERCENT,
    feeXrp: dropsToXrpString(feeDrops),
    feeDrops: feeDrops.toString(),
    feeTxHash: found.feePayment ?? null,
    feeAddress: feeAddress || null,
    source: 'web',
    telegramUserId: null,
    buySlippage: null,
    sellSlippage: null,
    createdAt,
    updatedAt: createdAt,
  };
}

async function fetchRegistryMeta() {
  try {
    return parseRegistryToml(await fetchText(`${REGISTRY_URL}/.well-known/xrp-ledger.toml`));
  } catch {
    return new Map();
  }
}

let syncing = false;

/** Add tokens that the public registry lists but the local database lacks. */
export async function syncRegistryTokens() {
  if (SYNC_OFF || syncing) return { added: 0 };
  syncing = true;
  let added = 0;
  try {
    const list = await fetchJson(`${REGISTRY_URL}/api/registry/tokens`);
    const toml = await fetchRegistryMeta();
    for (const item of Array.isArray(list?.tokens) ? list.tokens : []) {
      const network = String(item.network ?? '').toLowerCase();
      const issuer = String(item.issuer ?? '');
      if (!isNetwork(network) || !isAddress(issuer)) continue;
      if (getToken(network, issuer)) continue;
      const meta = toml.get(`${network}:${issuer}`) ?? {};
      const findUrl = (title) => meta.urls?.find((url) => url?.title === title)?.url || null;
      try {
        const token = await buildTokenFromChain({
          network,
          issuer,
          currency: String(item.currency ?? meta.currency ?? ''),
          ticker: String(item.ticker ?? meta.ticker ?? '').toUpperCase(),
          name: String(item.name ?? meta.name ?? ''),
          description: meta.description ?? '',
          logoUrl: meta.icon ?? null,
          website: findUrl('Website'),
          twitter: findUrl('X / Twitter'),
          telegram: findUrl('Telegram'),
        });
        if (!token.name || !token.ticker || !token.currencyCode) throw new Error('Registry record is incomplete.');
        insertToken(token);
        added += 1;
        console.log(`[registry-sync] imported $${token.ticker} on ${network} (${issuer})`);
      } catch (error) {
        console.warn(
          `[registry-sync] could not import ${item.ticker ?? issuer} on ${network}:`,
          error?.message ?? error,
        );
      }
    }
  } catch (error) {
    console.warn('[registry-sync] could not read the registry:', error?.message ?? error);
  } finally {
    syncing = false;
  }
  return { added };
}

/** Run once now and then every few minutes. */
export function startRegistrySync() {
  if (SYNC_OFF) return;
  void syncRegistryTokens();
  const timer = setInterval(() => void syncRegistryTokens(), SYNC_INTERVAL_MS);
  timer.unref?.();
}
