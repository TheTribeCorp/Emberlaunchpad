import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidClassicAddress } from 'xrpl';
import QRCode from 'qrcode';
import {
  ApiError,
  LAUNCH_DOMAIN,
  LAUNCH_FEE_PERCENT,
  NETWORK_MAP,
  TX_KEYS,
  dropsToXrpString,
  isAddress,
  isNetwork,
  isValidHash,
  launchFeeDrops,
  normalizeTokenMeta,
  parseLiquidity,
  tickerToCurrency,
  tierMaxDevPercent,
  MIN_SUPPLY,
  MAX_SUPPLY,
  PRESALE_FEE_DROPS,
  PRESALE_GO_LIVE_DELAY_SECONDS,
  PRESALE_LOCK_DAYS,
  PRESALE_MAX_DEV_PERCENT,
  PRESALE_MAX_DURATION_HOURS,
  PRESALE_MIN_DURATION_HOURS,
} from './config.mjs';
import {
  listTokens,
  getToken,
  insertToken,
  updateTokenMeta,
  insertAsset,
  getAsset,
  getFeeTotals,
  getFundRequest,
  markFundRequestFunded,
  getSetting,
  insertDevEscrow,
  getDevEscrow,
  updateDevEscrow,
  listEscrowsByOwner,
  getPresale,
  listPresales,
  presaleStats,
  insertDevEarning,
  getDevEarningByTxHash,
  listDevEarningsByOwner,
} from './db.mjs';
import {
  createPresaleDraft,
  finishPresaleActivation,
  presaleView,
  verifyPresaleSetupTxs,
} from './presale.mjs';
import { issuerAllowsTokenEscrow, rippleToUnix, TOKEN_ESCROW_FLAG_MESSAGE } from './escrow.mjs';
import { createNonce, verifyAuth, requireSession } from './auth.mjs';
import {
  getAccountBalanceDrops,
  getReserves,
  rpc,
  verifyFeePaymentOnChain,
  verifyLaunchOnChain,
  verifyDevTradeOnChain,
} from './chain.mjs';
import { getFeeInfo } from './fees.mjs';
import { getPortfolio, loadMarket } from './market.mjs';
import { postTokenListing } from './channel.mjs';
import { syncTokenToRegistrySafe } from './toml-registry.mjs';
import { startRegistrySync } from './registry-sync.mjs';
import * as xrplTo from './xrplto.mjs';
import { claimFarm, listFarmPools, refreshFarm, registerFarm, startFarmWorker } from './farm.mjs';

const app = express();
const PORT = Number(process.env.PORT ?? 8787);

app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'ember-api', time: new Date().toISOString() });
});

/* ---------- Network ---------- */

app.get('/api/network/reserves', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  const reserves = await getReserves(network);
  res.json({ network, ...reserves });
});

app.get('/api/fees', (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  res.json({
    ...getFeeInfo(network),
    launchDomain: LAUNCH_DOMAIN || null,
    presale: {
      feeXrp: dropsToXrpString(PRESALE_FEE_DROPS),
      feeDrops: PRESALE_FEE_DROPS.toString(),
      maxDevPercent: PRESALE_MAX_DEV_PERCENT,
      lockDays: PRESALE_LOCK_DAYS,
      goLiveDelaySeconds: PRESALE_GO_LIVE_DELAY_SECONDS,
      minDurationHours: PRESALE_MIN_DURATION_HOURS,
      maxDurationHours: PRESALE_MAX_DURATION_HOURS,
    },
  });
});

app.get('/api/stats', (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  const tokens = listTokens(network);
  const liquidity = tokens.reduce((sum, token) => sum + Number(token.liquidityXrp || 0), 0);
  const fees = getFeeTotals(network);
  const presale = presaleStats(network);
  res.json({
    network,
    tokensLaunched: tokens.length,
    xrpInPools: String(liquidity),
    feesEarnedDrops: fees.feeDrops,
    feesEarnedXrp: dropsToXrpString(fees.feeDrops),
    launchFeePercent: LAUNCH_FEE_PERCENT,
    presaleXrpRaisedDrops: presale.xrpRaisedDrops,
    presaleXrpRaised: dropsToXrpString(presale.xrpRaisedDrops),
    presalesLaunched: presale.presalesLaunched,
    presalesActive: presale.presalesActive,
    presalesTotal: presale.presalesTotal,
    presaleFeeXrp: dropsToXrpString(PRESALE_FEE_DROPS),
  });
});

app.get('/api/network/account', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const address = String(req.query.address ?? '');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');
  try {
    const info = await rpc(network, 'account_info', [
      { account: address, ledger_index: 'validated' },
    ]);
    res.json({
      exists: true,
      balanceDrops: String(info.account_data.Balance),
      ownerCount: Number(info.account_data.OwnerCount ?? 0),
    });
  } catch (error) {
    if (error.rpcCode === 'actNotFound') {
      return res.json({ exists: false, balanceDrops: '0', ownerCount: 0 });
    }
    throw new ApiError(502, 'Could not read that account from the XRP Ledger. Try again.');
  }
});

/* ---------- Auth ---------- */

app.post('/api/auth/nonce', createNonce);
app.post('/api/auth/verify', verifyAuth);

/* ---------- Liquidity farming ---------- */

app.get('/api/farm/pools', (_req, res) => {
  res.json({ farms: listFarmPools() });
});

app.get('/api/farm/:poolId', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const address = req.query.address ? String(req.query.address) : undefined;
  res.json(await refreshFarm(req.params.poolId, { network, address }));
});

app.post('/api/farm/:poolId/register', requireSession('farm'), async (req, res) => {
  const network = String(req.body?.network ?? req.session.network);
  if (network !== req.session.network) {
    throw new ApiError(403, 'Your farm session is for a different network.');
  }
  res.json(await registerFarm(req.params.poolId, { network, address: req.session.address }));
});

app.post('/api/farm/:poolId/claim', requireSession('farm'), async (req, res) => {
  const network = String(req.body?.network ?? req.session.network);
  if (network !== req.session.network) {
    throw new ApiError(403, 'Your farm session is for a different network.');
  }
  res.json(await claimFarm(req.params.poolId, { network, address: req.session.address }));
});

/* ---------- Assets ---------- */

const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function hasImageSignature(mime, data) {
  if (mime === 'image/png') {
    return data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  }
  if (mime === 'image/jpeg') {
    return data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === 'image/gif') {
    return data.length > 6 && data.subarray(0, 4).toString('ascii') === 'GIF8';
  }
  if (mime === 'image/webp') {
    return (
      data.length > 12 &&
      data.subarray(0, 4).toString('ascii') === 'RIFF' &&
      data.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

app.post('/api/assets', requireSession('launch', 'edit'), (req, res) => {
  const { dataUrl } = req.body ?? {};
  if (typeof dataUrl !== 'string') throw new ApiError(400, 'Choose an image file.');
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new ApiError(400, 'Logo must be a PNG, JPG, WEBP or GIF image.');
  const mime = match[1];
  if (!IMAGE_TYPES[mime]) throw new ApiError(400, 'Logo must be a PNG, JPG, WEBP or GIF image.');
  let data;
  try {
    data = Buffer.from(match[2], 'base64');
  } catch {
    throw new ApiError(400, 'Image data is invalid.');
  }
  if (data.length < 32) throw new ApiError(400, 'Image file is empty.');
  if (data.length > 2 * 1024 * 1024) throw new ApiError(413, 'Logo must be 2 MB or smaller.');
  if (!hasImageSignature(mime, data)) throw new ApiError(400, 'Image file does not match its type.');

  const id = crypto.randomUUID();
  insertAsset({ id, mime, data, createdAt: new Date().toISOString() });
  res.status(201).json({ url: `/api/assets/${id}` });
});

app.get('/api/assets/:id', (req, res) => {
  const { id } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new ApiError(404, 'Image not found.');
  const asset = getAsset(id);
  if (!asset) throw new ApiError(404, 'Image not found.');
  res.setHeader('Content-Type', asset.mime);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.send(Buffer.from(asset.data));
});

/* ---------- Tokens ---------- */

app.get('/api/tokens', (req, res) => {
  const { network } = req.query;
  if (network !== undefined && !isNetwork(String(network))) {
    throw new ApiError(400, 'Unknown network.');
  }
  res.json({ tokens: listTokens(network ? String(network) : undefined) });
});

app.get('/api/tokens/:network/:issuer', (req, res) => {
  const { network, issuer } = req.params;
  if (!isNetwork(network)) throw new ApiError(404, 'Token not found.');
  if (!isAddress(issuer)) throw new ApiError(404, 'Token not found.');
  const token = getToken(network, issuer);
  if (!token) throw new ApiError(404, 'Token not found in the Ember registry.');
  res.json({ token });
});

/* ---------- Market (live AMM prices, charts, portfolio) ---------- */

app.get('/api/market', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  try {
    const market = await loadMarket(network);
    res.json({ network, ...market });
  } catch (error) {
    console.error('[market] could not load market:', error?.message ?? error);
    throw new ApiError(502, 'Could not read pools from the XRP Ledger. Try again.');
  }
});

app.get('/api/portfolio', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const address = String(req.query.address ?? '');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');
  try {
    res.json(await getPortfolio(network, address));
  } catch (error) {
    console.error('[market] could not load portfolio:', error?.message ?? error);
    throw new ApiError(502, 'Could not read that wallet from the XRP Ledger. Try again.');
  }
});

/* ---------- Website trade earnings ---------- */

// The trade fee totals for a token owner, from bot and website trades.
app.get('/api/earnings', (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const address = String(req.query.address ?? '');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');
  const rows = listDevEarningsByOwner(address, network);
  let totalFeeDrops = 0n;
  let botCount = 0;
  let websiteCount = 0;
  const byToken = new Map();
  const trades = [];
  for (const row of rows) {
    const feeDrops = BigInt(row.fee_drops || '0');
    const isBot = Boolean(row.trader_telegram_user_id);
    totalFeeDrops += feeDrops;
    if (isBot) botCount += 1;
    else websiteCount += 1;
    const key = row.issuer ?? row.ticker ?? 'unknown';
    const entry = byToken.get(key) ?? {
      issuer: row.issuer,
      ticker: row.ticker ?? '',
      feeDrops: 0n,
      count: 0,
      botCount: 0,
      websiteCount: 0,
      lastAt: row.created_at,
    };
    entry.feeDrops += feeDrops;
    entry.count += 1;
    if (isBot) entry.botCount += 1;
    else entry.websiteCount += 1;
    byToken.set(key, entry);
    trades.push({
      id: row.id,
      side: row.side,
      issuer: row.issuer,
      ticker: row.ticker ?? '',
      feeDrops: feeDrops.toString(),
      feeXrp: dropsToXrpString(feeDrops),
      tradeXrp: dropsToXrpString(row.trade_xrp_drops || '0'),
      traderAddress: row.trader_address ?? null,
      source: isBot ? 'bot' : 'website',
      txHash: row.tx_hash ?? null,
      createdAt: row.created_at,
    });
  }
  const tokens = [...byToken.values()]
    .sort((a, b) => (b.feeDrops > a.feeDrops ? 1 : b.feeDrops < a.feeDrops ? -1 : 0))
    .map((entry) => ({
      ...entry,
      feeDrops: entry.feeDrops.toString(),
      feeXrp: dropsToXrpString(entry.feeDrops),
    }));
  res.json({
    network,
    address,
    totalFeeDrops: totalFeeDrops.toString(),
    totalFeeXrp: dropsToXrpString(totalFeeDrops),
    tradeCount: rows.length,
    botCount,
    websiteCount,
    tokens,
    trades,
  });
});

// A website trade pays the developer fee straight to the token owner. The
// browser sends the two transaction hashes so the owner sees the fee in Earnings.
app.post('/api/earnings', async (req, res) => {
  const body = req.body ?? {};
  const network = String(body.network ?? '');
  const issuer = String(body.issuer ?? '');
  const side = String(body.side ?? '');
  const traderAddress = String(body.traderAddress ?? '');
  const feeTxHash = String(body.feeTxHash ?? '').toUpperCase();
  const tradeTxHash = String(body.txHash ?? '').toUpperCase();
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(issuer)) throw new ApiError(400, 'Enter a valid token issuer address.');
  if (side !== 'buy' && side !== 'sell') throw new ApiError(400, 'Side must be buy or sell.');
  if (!isAddress(traderAddress)) throw new ApiError(400, 'Enter a valid trader address.');
  if (!isValidHash(feeTxHash) || !isValidHash(tradeTxHash)) throw new ApiError(400, 'Enter valid transaction hashes.');
  const token = getToken(network, issuer);
  if (!token) throw new ApiError(404, 'Token not found in the Ember registry.');
  if (traderAddress === token.owner) throw new ApiError(400, 'Trading your own token has no developer fee.');
  if (token.source === 'external' || token.owner === token.issuer) {
    throw new ApiError(400, 'This token has no developer fee.');
  }
  if (getDevEarningByTxHash(network, feeTxHash)) {
    res.json({ ok: true, recorded: false });
    return;
  }
  const { tradeXrpDrops } = await verifyDevTradeOnChain({
    network,
    side,
    issuer,
    currencyCode: token.currencyCode,
    traderAddress,
    owner: token.owner,
    feeDrops: String(body.feeDrops ?? '0'),
    feeTxHash,
    tradeTxHash,
  });
  try {
    insertDevEarning({
      id: crypto.randomUUID(),
      network,
      tokenId: token.id ?? null,
      issuer: token.issuer,
      ticker: token.ticker,
      owner: token.owner,
      traderTelegramUserId: null,
      traderAddress,
      side,
      tradeXrpDrops: tradeXrpDrops.toString(),
      feeDrops: String(body.feeDrops ?? '0'),
      txHash: feeTxHash,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[earnings] could not save website trade:', error?.message ?? error);
    throw new ApiError(500, 'Could not save the trade to earnings.');
  }
  res.json({ ok: true, recorded: true });
});

const CORE_TX_KEYS = [
  'fundIssuer',
  'fundPool',
  'feePayment',
  'issuerRipple',
  'issuerLock',
  'poolTrust',
  'issuePool',
  'ammCreate',
  'lockIssuerKey',
  'lockIssuerMaster',
  'lockPoolKey',
  'lockPoolMaster',
];

app.post('/api/tokens', requireSession('launch'), async (req, res) => {
  const body = req.body ?? {};
  const session = req.session;

  if (!isNetwork(body.network)) throw new ApiError(400, 'Unknown network.');
  if (body.network !== session.network) {
    throw new ApiError(403, 'Your launch session is for a different network.');
  }
  const owner = session.address;
  if (body.owner !== undefined && body.owner !== owner) {
    throw new ApiError(403, 'Launcher wallet does not match the signed-in wallet.');
  }

  if (!isValidClassicAddress(body.issuer) || !isValidClassicAddress(body.pool)) {
    throw new ApiError(400, 'Issuer or LP account address is invalid.');
  }
  if (body.issuer === body.pool || body.issuer === owner || body.pool === owner) {
    throw new ApiError(400, 'Issuer, LP account and launcher wallet must be different accounts.');
  }

  const meta = normalizeTokenMeta(body);

  const ticker = typeof body.ticker === 'string' ? body.ticker.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{3,20}$/.test(ticker)) {
    throw new ApiError(400, 'Ticker must be 3 to 20 uppercase letters or numbers.');
  }
  if (ticker === 'XRP') throw new ApiError(400, 'XRP is reserved and cannot be a ticker.');

  const supplyRaw = typeof body.supply === 'string' ? body.supply.trim() : String(body.supply ?? '');
  if (!/^\d{1,18}$/.test(supplyRaw)) throw new ApiError(400, 'Supply must be a whole number.');
  const supply = BigInt(supplyRaw);
  if (supply < MIN_SUPPLY || supply > MAX_SUPPLY) {
    throw new ApiError(400, 'Supply is outside the supported range.');
  }

  const liquidity = parseLiquidity(body.liquidityXrp);
  if (!liquidity) {
    throw new ApiError(400, 'Liquidity must be 10 XRP or more, with up to 6 decimals.');
  }

  const devPercent = Number(body.devPercent);
  if (!Number.isInteger(devPercent) || devPercent < 0 || devPercent > 90) {
    throw new ApiError(400, 'Dev claim must be a whole number from 0% to 90%.');
  }
  const maxDev = tierMaxDevPercent(liquidity.xrp);
  if (devPercent > maxDev) {
    throw new ApiError(
      400,
      `${liquidity.xrp} XRP liquidity allows a dev claim of up to ${maxDev}%.`,
    );
  }

  const tradingFee = Number(body.tradingFee ?? 300);
  if (!Number.isInteger(tradingFee) || tradingFee < 0 || tradingFee > 1000) {
    throw new ApiError(400, 'Trading fee must be a whole number from 0 to 1000.');
  }

  if (meta.logoUrl?.startsWith('/api/assets/')) {
    const assetId = meta.logoUrl.slice('/api/assets/'.length);
    if (!getAsset(assetId)) throw new ApiError(400, 'Uploaded logo was not found.');
  }

  const txsIn = body.txs && typeof body.txs === 'object' ? body.txs : {};
  const txs = {};
  for (const key of TX_KEYS) {
    if (txsIn[key] === undefined || txsIn[key] === null || txsIn[key] === '') continue;
    if (!isValidHash(txsIn[key])) throw new ApiError(400, `Transaction hash "${key}" is invalid.`);
    txs[key] = String(txsIn[key]).toUpperCase();
  }
  for (const key of CORE_TX_KEYS) {
    if (!txs[key]) throw new ApiError(400, `Missing transaction hash "${key}".`);
  }
  if (body.ammCreateHash && isValidHash(body.ammCreateHash) && body.ammCreateHash.toUpperCase() !== txs.ammCreate) {
    throw new ApiError(400, 'AMM create hash does not match.');
  }

  if (getToken(body.network, body.issuer)) {
    throw new ApiError(409, 'This token is already in the registry.');
  }

  const feeDrops = launchFeeDrops(liquidity.drops);
  const feeXrp = dropsToXrpString(feeDrops);
  const feeDestination = getFeeInfo(body.network);
  await verifyFeePaymentOnChain({
    network: body.network,
    hash: txs.feePayment,
    owner,
    feeAddress: feeDestination.feeAddress,
    feeDrops,
  });

  const currencyCode = tickerToCurrency(ticker);
  const verified = await verifyLaunchOnChain({
    network: body.network,
    issuer: body.issuer,
    pool: body.pool,
    currencyCode,
  });

  if (getToken(body.network, body.issuer)) {
    throw new ApiError(409, 'This token is already in the registry.');
  }

  const now = new Date().toISOString();
  const token = {
    id: crypto.randomUUID(),
    network: body.network,
    issuer: body.issuer,
    owner,
    pool: body.pool,
    ...meta,
    ticker,
    supply: supply.toString(),
    liquidityXrp: liquidity.raw,
    devPercent,
    poolPercent: 100 - devPercent,
    tradingFee,
    currencyCode,
    lpTokenCurrency: verified.lpTokenCurrency,
    lpTokenIssuer: verified.lpTokenIssuer,
    txs,
    ammCreateHash: txs.ammCreate,
    feePercent: LAUNCH_FEE_PERCENT,
    feeXrp,
    feeDrops: feeDrops.toString(),
    feeTxHash: txs.feePayment,
    feeAddress: feeDestination.feeAddress,
    source: 'web',
    telegramUserId: null,
    createdAt: now,
    updatedAt: now,
  };

  const saved = insertToken(token);
  syncTokenToRegistrySafe(saved, 'web launch');
  void postTokenListing(saved).catch((error) => {
    console.error('[listing] channel post failed:', error?.message ?? error);
  });
  res.status(201).json({ token: saved });
});

app.put('/api/tokens/:network/:issuer', requireSession('edit'), (req, res) => {
  const { network, issuer } = req.params;
  if (!isNetwork(network)) throw new ApiError(404, 'Token not found.');
  if (!isAddress(issuer)) throw new ApiError(404, 'Token not found.');
  const token = getToken(network, issuer);
  if (!token) throw new ApiError(404, 'Token not found in the Ember registry.');

  const session = req.session;
  if (session.network !== network) throw new ApiError(403, 'Your session is for a different network.');
  if (session.address !== token.owner) {
    throw new ApiError(403, 'Only the wallet that launched this token can edit its metadata.');
  }

  const body = req.body ?? {};
  if (body.ticker !== undefined && String(body.ticker).trim().toUpperCase() !== token.ticker) {
    throw new ApiError(400, 'The ticker is fixed on-chain and cannot be edited.');
  }

  const meta = normalizeTokenMeta(body, { partial: true });
  if (meta.logoUrl?.startsWith('/api/assets/')) {
    const assetId = meta.logoUrl.slice('/api/assets/'.length);
    if (!getAsset(assetId)) throw new ApiError(400, 'Uploaded logo was not found.');
  }
  if (!Object.keys(meta).length) throw new ApiError(400, 'No metadata fields were sent.');

  const merged = {
    name: token.name,
    description: token.description,
    logoUrl: token.logoUrl,
    website: token.website,
    twitter: token.twitter,
    telegram: token.telegram,
    ...meta,
  };

  const saved = updateTokenMeta(network, issuer, merged, new Date().toISOString());
  syncTokenToRegistrySafe(saved, 'web metadata edit');
  res.json({ token: saved });
});

/* ---------- Token escrow (any holder) ---------- */

function escrowView(row) {
  return {
    id: row.id,
    network: row.network,
    owner: row.owner,
    destination: row.destination || row.owner,
    issuer: row.issuer,
    currencyCode: row.currency_code,
    ticker: row.ticker,
    amount: row.amount,
    beginAt: Number(row.begin_at || Math.floor(new Date(row.created_at).getTime() / 1000)),
    finishAfter: Number(row.finish_after),
    cancelAfter: Number(row.cancel_after),
    sequence: Number(row.sequence),
    createTxHash: row.create_tx_hash,
    finishTxHash: row.finish_tx_hash,
    status: row.status,
    createdAt: row.created_at,
  };
}

function issuedTicker(currency) {
  if (/^[A-Z0-9]{3}$/.test(currency)) return currency;
  if (/^[0-9A-Fa-f]{40}$/.test(currency)) {
    const raw = Buffer.from(currency, 'hex').toString('utf8').replace(/\0+$/g, '');
    if (/^[\x20-\x7e]+$/.test(raw)) return raw.toUpperCase();
  }
  return currency;
}

app.get('/api/escrow/holdings', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const address = String(req.query.address ?? '');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');
  let lines = [];
  try {
    const result = await rpc(network, 'account_lines', [{ account: address, ledger_index: 'validated' }]);
    lines = result.lines ?? [];
  } catch (error) {
    if (error.rpcCode === 'actNotFound') return res.json({ holdings: [] });
    throw new ApiError(502, 'Could not read your tokens from the XRP Ledger. Try again.');
  }
  const held = lines.filter((line) => line.currency !== 'XRP' && Number(line.balance) > 0);
  const issuers = [...new Set(held.map((line) => line.account))];
  const lockable = new Map(
    await Promise.all(
      issuers.map(async (issuer) => [issuer, await issuerAllowsTokenEscrow({ network, issuer })]),
    ),
  );
  const holdings = held
    .map((line) => {
      const token = getToken(network, line.account);
      const match = token && token.currencyCode === line.currency ? token : null;
      const canLock = lockable.get(line.account) !== false;
      return {
        issuer: line.account,
        currencyCode: line.currency,
        ticker: match?.ticker ?? issuedTicker(line.currency),
        name: match?.name ?? issuedTicker(line.currency),
        balance: String(line.balance),
        logoUrl: match?.logoUrl ?? null,
        tokenId: match?.id ?? null,
        lockable: canLock,
        lockMessage: canLock ? null : TOKEN_ESCROW_FLAG_MESSAGE,
      };
    })
    .sort((a, b) => Number(b.balance) - Number(a.balance));
  res.json({ holdings });
});

app.get('/api/escrow/mine', (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const address = String(req.query.address ?? '');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');
  res.json({ escrows: listEscrowsByOwner(address, network).map(escrowView) });
});

app.post('/api/escrow', requireSession('escrow'), async (req, res) => {
  const body = req.body ?? {};
  const session = req.session;
  const network = body.network;
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (network !== session.network) throw new ApiError(403, 'Your escrow session is for a different network.');
  if (!isValidHash(body.txHash)) throw new ApiError(400, 'Escrow transaction hash is invalid.');
  if (!isAddress(body.issuer)) throw new ApiError(400, 'Token issuer is invalid.');
  if (typeof body.currencyCode !== 'string' || !body.currencyCode) throw new ApiError(400, 'Token code is missing.');

  let tx;
  try {
    tx = await rpc(network, 'tx', [{ transaction: String(body.txHash).toUpperCase() }]);
  } catch (error) {
    throw new ApiError(422, `The escrow transaction could not be read from the ledger. ${error.message}`);
  }
  if (tx.validated !== true) throw new ApiError(422, 'The escrow transaction is not validated yet. Try again in a moment.');
  if (tx.meta?.TransactionResult !== 'tesSUCCESS') throw new ApiError(422, 'The escrow transaction failed on the ledger.');
  if (tx.TransactionType !== 'EscrowCreate') throw new ApiError(422, 'That transaction is not an escrow.');
  if (tx.Account !== session.address) throw new ApiError(422, 'The escrow was not signed by your wallet.');
  if (tx.Destination !== session.address) throw new ApiError(422, 'This escrow does not return the tokens to your wallet.');
  if (tx.Amount?.currency !== body.currencyCode || tx.Amount?.issuer !== body.issuer) {
    throw new ApiError(422, 'The escrow token does not match.');
  }
  const finishAfter = rippleToUnix(tx.FinishAfter);
  const cancelAfter = rippleToUnix(tx.CancelAfter);
  if (!Number.isFinite(finishAfter) || !Number.isFinite(cancelAfter)) {
    throw new ApiError(422, 'The escrow dates are not valid.');
  }
  const amount = String(tx.Amount?.value ?? '');
  if (!(Number(amount) > 0)) throw new ApiError(422, 'The escrow amount is not valid.');
  if (listEscrowsByOwner(session.address, network).some((row) => row.create_tx_hash === tx.hash)) {
    throw new ApiError(409, 'This escrow is already saved.');
  }
  const token = getToken(network, tx.Amount.issuer);
  const now = new Date().toISOString();
  const saved = insertDevEscrow({
    id: crypto.randomUUID(),
    network,
    tokenId: token?.id ?? null,
    telegramUserId: null,
    owner: session.address,
    destination: session.address,
    issuer: tx.Amount.issuer,
    currencyCode: tx.Amount.currency,
    ticker: typeof body.ticker === 'string' && body.ticker.trim() ? body.ticker.trim().toUpperCase().slice(0, 20) : issuedTicker(tx.Amount.currency),
    amount,
    finishAfter,
    cancelAfter,
    beginAt: Math.floor(Date.now() / 1000),
    sequence: tx.Sequence,
    createTxHash: tx.hash,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });
  res.status(201).json({ escrow: escrowView(saved) });
});

app.post('/api/escrow/:id/claim', requireSession('escrow'), async (req, res) => {
  const { id } = req.params;
  const body = req.body ?? {};
  const row = getDevEscrow(id);
  if (!row) throw new ApiError(404, 'Escrow not found.');
  if (row.network !== req.session.network) throw new ApiError(403, 'Your escrow session is for a different network.');
  if (row.owner !== req.session.address && (row.destination || row.owner) !== req.session.address) {
    throw new ApiError(403, 'Only the escrow owner can claim it.');
  }
  if (row.status !== 'pending') throw new ApiError(409, `This escrow is already ${row.status}.`);
  if (!isValidHash(body.txHash)) throw new ApiError(400, 'Claim transaction hash is invalid.');
  let tx;
  try {
    tx = await rpc(row.network, 'tx', [{ transaction: String(body.txHash).toUpperCase() }]);
  } catch (error) {
    throw new ApiError(422, `The claim transaction could not be read from the ledger. ${error.message}`);
  }
  if (tx.validated !== true) throw new ApiError(422, 'The claim transaction is not validated yet. Try again in a moment.');
  if (tx.meta?.TransactionResult !== 'tesSUCCESS') throw new ApiError(422, 'The claim transaction failed on the ledger.');
  if (tx.TransactionType !== 'EscrowFinish') throw new ApiError(422, 'That transaction is not an escrow claim.');
  if (tx.Owner !== row.owner || Number(tx.OfferSequence) !== Number(row.sequence)) {
    throw new ApiError(422, 'The claim does not match this escrow.');
  }
  const updated = updateDevEscrow(
    row.id,
    { status: 'finished', finishTxHash: tx.hash, error: null },
    new Date().toISOString(),
  );
  res.json({ escrow: escrowView(updated) });
});

/* ---------- Presales ---------- */

function presaleSetupView(setup) {
  return {
    issuer: setup.issuer,
    escrow: setup.escrow,
    currencyCode: setup.currencyCode,
    feeAddress: setup.feeAddress,
    devTrustRequired: Boolean(setup.devTrustRequired),
    launchDomain: setup.launchDomain ?? null,
    issuerFundingDrops: setup.issuerFundingDrops,
    escrowFundingDrops: setup.escrowFundingDrops,
    devTrustReserveDrops: setup.devTrustReserveDrops,
    feeBufferDrops: setup.feeBufferDrops,
    feeDrops: setup.feeDrops,
    totalDrops: setup.totalDrops,
    reservesLive: Boolean(setup.reservesLive),
  };
}

app.get('/api/presales', (req, res) => {
  const { network } = req.query;
  if (network !== undefined && !isNetwork(String(network))) throw new ApiError(400, 'Unknown network.');
  const scope = network ? String(network) : undefined;
  res.json({
    presales: listPresales({ network: scope }).map(presaleView),
    stats: presaleStats(scope),
  });
});

app.get('/api/presales/stats', (req, res) => {
  const { network } = req.query;
  if (network !== undefined && !isNetwork(String(network))) throw new ApiError(400, 'Unknown network.');
  res.json(presaleStats(network ? String(network) : undefined));
});

app.get('/api/presales/:id', (req, res) => {
  const presale = getPresale(req.params.id);
  if (!presale || presale.status === 'draft') throw new ApiError(404, 'Presale not found.');
  res.json({ presale: presaleView(presale) });
});

app.post('/api/presales', requireSession('launch'), async (req, res) => {
  const body = req.body ?? {};
  if (!isNetwork(body.network)) throw new ApiError(400, 'Unknown network.');
  if (body.network !== req.session.network) throw new ApiError(403, 'Your session is for a different network.');
  if (body.owner !== undefined && body.owner !== req.session.address) {
    throw new ApiError(403, 'Launcher wallet does not match the signed-in wallet.');
  }
  const logoUrl = typeof body.logoUrl === 'string' ? body.logoUrl : '';
  if (logoUrl.startsWith('/api/assets/')) {
    const assetId = logoUrl.slice('/api/assets/'.length);
    if (!getAsset(assetId)) throw new ApiError(400, 'Uploaded logo was not found.');
  }
  try {
    const draft = await createPresaleDraft({
      ...body,
      network: body.network,
      owner: req.session.address,
      telegramUserId: null,
    });
    res.status(201).json({ presale: presaleView(draft.presale), setup: presaleSetupView(draft.setup) });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, error?.message ?? 'Could not create the presale.');
  }
});

app.post('/api/presales/:id/activate', requireSession('launch'), async (req, res) => {
  const presale = getPresale(req.params.id);
  if (!presale) throw new ApiError(404, 'Presale not found.');
  if (presale.network !== req.session.network) throw new ApiError(403, 'Your session is for a different network.');
  if (presale.owner !== req.session.address) {
    throw new ApiError(403, 'Only the wallet that created this presale can make it live.');
  }
  if (presale.status !== 'draft') {
    res.json({ presale: presaleView(presale) });
    return;
  }
  const txs = await verifyPresaleSetupTxs(presale, req.body?.txs ?? {});
  const activated = await finishPresaleActivation(presale, txs);
  res.json({ presale: presaleView(activated) });
});

/* ---------- External funding page ---------- */

function xrpTextToDrops(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

async function fundRequestView(request) {
  const baseline = BigInt(request.baseline_drops ?? '0');
  let balance = baseline;
  try {
    balance = await getAccountBalanceDrops(request.network, request.address);
  } catch {
    /* show the stored state if the ledger is unreachable */
  }
  const received = balance > baseline ? balance - baseline : 0n;
  const required = xrpTextToDrops(request.amount_xrp) ?? 1_000_000n;
  let status = request.status;
  let fundedAt = request.funded_at;
  const now = new Date();
  if (status === 'pending') {
    if (received >= required) {
      const updated = markFundRequestFunded(request.id, now.toISOString(), received.toString());
      status = updated.status;
      fundedAt = updated.funded_at;
    } else if (new Date(request.expires_at).getTime() <= now.getTime()) {
      status = 'expired';
    }
  }
  const botUsername = getSetting('bot_username');
  return {
    id: request.id,
    network: request.network,
    address: request.address,
    amountXrp: request.amount_xrp,
    requiredXrp: dropsToXrpString(required),
    receivedXrp: dropsToXrpString(received),
    balanceXrp: dropsToXrpString(balance),
    status,
    createdAt: request.created_at,
    expiresAt: request.expires_at,
    fundedAt,
    launchFeePercent: LAUNCH_FEE_PERCENT,
    telegramUrl: botUsername ? `https://t.me/${botUsername}` : null,
  };
}

app.get('/api/fund/:id', async (req, res) => {
  const { id } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new ApiError(404, 'Funding request not found.');
  const request = getFundRequest(id);
  if (!request) throw new ApiError(404, 'Funding request not found.');
  res.json(await fundRequestView(request));
});

app.get('/api/fund/:id/qr.svg', async (req, res) => {
  const { id } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new ApiError(404, 'Funding request not found.');
  const request = getFundRequest(id);
  if (!request) throw new ApiError(404, 'Funding request not found.');
  const svg = await QRCode.toString(request.address, {
    type: 'svg',
    margin: 1,
    width: 512,
    errorCorrectionLevel: 'M',
    color: { dark: '#0b0a09', light: '#f5ecdd' },
  });
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(svg);
});

/* ---------- xrpl.to market data (lists, charts, trades) ---------- */

function xrplToFailure(error) {
  console.warn('[xrpl.to]', error?.message ?? error);
  return new ApiError(502, 'Could not read market data from xrpl.to. Try again.');
}

/* The first Ember launch, $EMBER. It is pinned first in every mainnet list. */
const PINNED_EMBER_ISSUER = 'r3hgE8Uu6T45FZgonYGZePWn5vZNaVBahF';

/* New launches: every Ember launch shows at the top, even when xrpl.to does not
   include it in that list. Hot, Trending and All: only $EMBER is pinned first;
   other Ember launches keep the xrpl.to order. */
async function addEmberLaunches(list, category) {
  const launched = listTokens('mainnet');
  if (launched.length === 0) return list;
  const emberByMd5 = new Map();
  for (const token of launched) {
    emberByMd5.set(xrplTo.tokenMd5(token.issuer, token.currencyCode), token);
  }
  const pinAll = category === 'new';
  const pinned = new Map();
  for (const [md5, token] of emberByMd5) {
    if (pinAll || token.issuer === PINNED_EMBER_ISSUER) pinned.set(md5, token);
  }
  const mark = (entry) =>
    entry.tags.includes('Ember launch')
      ? entry
      : { ...entry, tags: ['Ember launch', ...entry.tags].slice(0, 6) };
  const emberEntries = [];
  const seen = new Set();
  for (const entry of list.tokens) {
    if (pinned.has(entry.md5)) {
      seen.add(entry.md5);
      emberEntries.push(mark(entry));
    }
  }
  let added = 0;
  for (const [md5, token] of pinned) {
    if (seen.has(md5)) continue;
    seen.add(md5);
    let entry;
    try {
      const detail = await xrplTo.getTokenDetail(md5);
      entry = mark(detail.token);
    } catch {
      entry = {
        md5,
        issuer: token.issuer,
        currency: token.currencyCode,
        slug: `${token.issuer}-${token.currencyCode}`,
        name: token.name,
        ticker: token.ticker.toUpperCase(),
        priceXrp: null,
        priceUsd: null,
        change5m: null,
        change1h: null,
        change24h: null,
        change7d: null,
        volume24hXrp: null,
        marketcap: null,
        holders: null,
        tvl: null,
        createdAt: token.createdAt,
        logoUrl: token.logoUrl,
        verified: true,
        tags: ['Ember launch'],
      };
    }
    emberEntries.push(entry);
    added += 1;
  }
  const rest = list.tokens.filter((entry) => !pinned.has(entry.md5));
  return {
    ...list,
    total: (list.total ?? list.tokens.length) + added,
    tokens: [...emberEntries, ...rest],
  };
}

app.get('/api/xrplto/tokens', async (req, res) => {
  const category = String(req.query.category ?? 'hot').toLowerCase();
  if (!xrplTo.CATEGORIES.has(category)) throw new ApiError(400, 'Unknown category.');
  try {
    const list = await xrplTo.listTokens(category, Number(req.query.limit ?? 48));
    res.json(await addEmberLaunches(list, category));
  } catch (error) {
    throw xrplToFailure(error);
  }
});

app.get('/api/xrplto/token/:id', async (req, res) => {
  try {
    res.json(await xrplTo.getTokenDetail(req.params.id));
  } catch (error) {
    if (/not found/i.test(error?.message ?? '')) throw new ApiError(404, 'Token not found.');
    throw xrplToFailure(error);
  }
});

app.get('/api/xrplto/ohlc/:id', async (req, res) => {
  const range = String(req.query.range ?? '1D');
  const interval = req.query.interval ? String(req.query.interval) : undefined;
  const vsCurrency = String(req.query.vs_currency ?? 'XRP');
  try {
    res.json(await xrplTo.getOhlc(req.params.id, { range, interval, vsCurrency }));
  } catch (error) {
    throw xrplToFailure(error);
  }
});

app.get('/api/xrplto/history', async (req, res) => {
  let md5 = String(req.query.md5 ?? '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(md5)) {
    const issuer = String(req.query.issuer ?? '');
    const currency = String(req.query.currency ?? '');
    if (!isAddress(issuer) || !currency) throw new ApiError(400, 'Enter a valid token.');
    md5 = xrplTo.tokenMd5(issuer, currency);
  }
  try {
    res.json(await xrplTo.getHistory(md5, Number(req.query.limit ?? 25)));
  } catch (error) {
    throw xrplToFailure(error);
  }
});

app.get('/api/xrplto/thumb/:md5', async (req, res) => {
  try {
    const image = await xrplTo.getThumb(req.params.md5, Number(req.query.w ?? 128));
    res.setHeader('Content-Type', image.type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(image.buffer);
  } catch {
    throw new ApiError(404, 'Thumbnail not available.');
  }
});

/* ---------- One live AMM pool (for tokens outside the Ember registry) ---------- */

app.get('/api/pool', async (req, res) => {
  const network = String(req.query.network ?? 'mainnet');
  const issuer = String(req.query.issuer ?? '');
  const currency = String(req.query.currency ?? '');
  if (!isNetwork(network)) throw new ApiError(400, 'Unknown network.');
  if (!isAddress(issuer)) throw new ApiError(400, 'Enter a valid issuer address.');
  if (!currency) throw new ApiError(400, 'Token currency is missing.');
  try {
    const result = await rpc(network, 'amm_info', [
      { asset: { currency: 'XRP' }, asset2: { currency, issuer }, ledger_index: 'validated' },
    ]);
    const amm = result?.amm;
    if (!amm) throw new ApiError(404, 'This token has no XRP pool.');
    const xrpDrops = Number(amm.amount);
    const tokenReserve = Number(amm.amount2?.value);
    const tradingFee = Number(amm.trading_fee ?? 0);
    res.json({
      network,
      issuer,
      currencyCode: currency,
      price: xrpDrops > 0 && tokenReserve > 0 ? xrpDrops / 1_000_000 / tokenReserve : null,
      liquidityXrp: xrpDrops / 1_000_000,
      poolXrpDrops: String(xrpDrops),
      poolTokens: String(tokenReserve),
      tradingFee,
      feeRate: Math.min(0.01, Math.max(0, tradingFee / 100_000)),
      change24h: null,
      spark: [],
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (/ammNotFound|entryNotFound|actNotFound/i.test(String(error?.rpcCode ?? error?.message ?? ''))) {
      throw new ApiError(404, 'This token has no XRP pool.');
    }
    throw new ApiError(502, 'Could not read the pool from the XRP Ledger. Try again.');
  }
});

app.use('/api', (_req, _res, next) => next(new ApiError(404, 'API route not found.')));

/* ---------- Built website (served from the same address as /api) ---------- */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(process.env.EMBER_WEB_DIR ?? path.join(here, '..', 'dist'));
const WEB_INDEX = path.join(WEB_DIR, 'index.html');
const HAS_WEB = fs.existsSync(WEB_INDEX);
const ASSETS_DIR = path.join(WEB_DIR, 'assets') + path.sep;

if (HAS_WEB) {
  app.use(
    express.static(WEB_DIR, {
      index: false,
      setHeaders(res, filePath) {
        // Vite puts a content hash in each asset file name, so these can be cached for a long time.
        if (filePath.startsWith(ASSETS_DIR)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }),
  );
}

// Page routes such as /trade and /earnings are handled by React Router in the browser.
app.use((req, res, next) => {
  if (!HAS_WEB) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const wantsPage = String(req.headers.accept ?? '').includes('text/html') || path.extname(req.path) === '';
  if (!wantsPage) return next();
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(WEB_INDEX);
});

app.use((error, _req, res, _next) => {
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request is too large. Images must be 2 MB or smaller.' });
  }
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Request body is not valid JSON.' });
  }
  const status = error instanceof ApiError ? error.status : 500;
  if (status >= 500) console.error('[api error]', error);
  return res.status(status).json({
    error: error instanceof ApiError ? error.message : 'Something went wrong on the server.',
    ...(error instanceof ApiError && error.details ? { details: error.details } : {}),
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Ember API listening on http://0.0.0.0:${PORT}`);
  console.log(`Networks: ${Object.values(NETWORK_MAP).map((n) => n.label).join(', ')}`);
  startRegistrySync();
  startFarmWorker();
});
