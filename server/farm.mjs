import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { Client, Wallet } from 'xrpl';
import { ApiError, NETWORK_MAP, isAddress, isNetwork } from './config.mjs';
import { rpc } from './chain.mjs';
import {
  applyFarmSync,
  finishFarmClaim,
  getFarmAccount,
  getFarmCampaign,
  getFarmClaim,
  insertFarmAccount,
  insertFarmCampaign,
  listFarmAccounts,
  listFarmClaims,
  listPendingFarmClaims,
  reserveFarmClaim,
  updateFarmCampaignLastSync,
  updateFarmCampaignSchedule,
} from './db.mjs';
import {
  allocateInterval,
  microsToIssuedValue,
  microsToTokenString,
  parseTokenToMicros,
} from './farm-math.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FARM_CONFIG = JSON.parse(fs.readFileSync(path.join(here, '../shared/farm.json'), 'utf8'));
const POOLS = Array.isArray(FARM_CONFIG.pools) ? FARM_CONFIG.pools : [];
const POOL_MAP = new Map(POOLS.map((pool) => [pool.id, pool]));

const MIN_CLAIM_MICROS = parseTokenToMicros(String(FARM_CONFIG.minClaim ?? '1')) ?? 1_000_000n;
const MIN_CLAIM_TOKENS = microsToTokenString(MIN_CLAIM_MICROS);
const MAX_BUDGET_MICROS = 1_000_000_000n * 1_000_000n;
const SYNC_FRESH_MS = 5_000;
const PENDING_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;

const runtimeByPool = new Map();
let farmQueue = Promise.resolve();
let signerCache = { key: '', wallet: null, warnedKey: '' };
let farmWorkerStarted = false;

function withFarmLock(task) {
  const run = farmQueue.then(task, task);
  farmQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function runtimeConfig(pool) {
  const cached = runtimeByPool.get(pool.id);
  if (cached) return cached;

  const budgetRaw = (process.env.EMBER_FARM_REWARD_BUDGET ?? '').trim() || pool.rewardBudget;
  let budgetMicros = parseTokenToMicros(budgetRaw);
  if (!budgetMicros || budgetMicros <= 0n || budgetMicros > MAX_BUDGET_MICROS) {
    console.warn(`[farm] EMBER_FARM_REWARD_BUDGET is invalid for ${pool.id}. Using the shared config value.`);
    budgetMicros = parseTokenToMicros(pool.rewardBudget) ?? 0n;
  }

  let durationDays = Number((process.env.EMBER_FARM_DURATION_DAYS ?? '').trim() || pool.durationDays);
  if (!Number.isFinite(durationDays) || durationDays < 1 || durationDays > 3650) {
    console.warn(`[farm] EMBER_FARM_DURATION_DAYS is invalid for ${pool.id}. Using the shared config value.`);
    durationDays = Number(pool.durationDays);
  }

  const value = {
    budgetMicros,
    durationMs: Math.round(durationDays * 86_400_000),
  };
  runtimeByPool.set(pool.id, value);
  return value;
}

function getPool(poolId) {
  const pool = POOL_MAP.get(String(poolId));
  if (!pool) throw new ApiError(404, 'Farming pool not found.');
  return pool;
}

function getPoolForNetwork(poolId, network) {
  const pool = getPool(poolId);
  if (!isNetwork(network) || network !== pool.network) {
    throw new ApiError(404, 'This farm is not live on that network.');
  }
  return pool;
}

export function listFarmPools() {
  return POOLS.map((pool) => ({
    id: pool.id,
    network: pool.network,
    issuer: pool.issuer,
    name: pool.name,
    ticker: pool.ticker,
    rewardTicker: pool.rewardTicker,
    season: pool.season ?? 1,
  }));
}

function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

/** Derive the reward wallet from a BIP39 phrase, family seed, or raw XRPL private key. */
export function walletFromRewardSecret(input) {
  const clean = String(input ?? '').trim();
  if (!clean) throw new Error('Enter a seed phrase, family seed, or private key.');
  const words = clean.split(/\s+/);

  if (words.length >= 12) {
    if (words.length > 24) throw new Error('Seed phrases have 12 to 24 words.');
    return Wallet.fromMnemonic(words.join(' ').toLowerCase());
  }

  if (/^s[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(clean)) {
    return Wallet.fromSeed(clean);
  }

  const hexKey = clean.replace(/^0x/i, '');
  if (/^ED[0-9a-fA-F]{64}$/i.test(hexKey)) {
    const privateKey = `ED${hexKey.slice(2).toUpperCase()}`;
    const publicKey = `ED${bytesToHex(ed25519.getPublicKey(Buffer.from(hexKey.slice(2), 'hex')))}`;
    return new Wallet(publicKey, privateKey);
  }
  if (/^00[0-9a-fA-F]{64}$/i.test(hexKey)) {
    const publicKey = bytesToHex(secp256k1.getPublicKey(Buffer.from(hexKey.slice(2), 'hex'), true));
    return new Wallet(publicKey, hexKey.toUpperCase());
  }
  if (/^[0-9a-fA-F]{64}$/i.test(hexKey)) {
    const publicKey = bytesToHex(secp256k1.getPublicKey(Buffer.from(hexKey, 'hex'), true));
    return new Wallet(publicKey, `00${hexKey.toUpperCase()}`);
  }

  return Wallet.fromSeed(clean);
}

function getRewardWallet() {
  const seed = (process.env.EMBER_FARM_REWARD_SEED ?? '').trim();
  if (!seed) return null;
  const key = crypto.createHash('sha256').update(seed).digest('hex');
  if (signerCache.key === key) return signerCache.wallet;

  let wallet = null;
  try {
    wallet = walletFromRewardSecret(seed);
  } catch {
    if (signerCache.warnedKey !== key) {
      console.warn('[farm] EMBER_FARM_REWARD_SEED is not a valid seed phrase, family seed, or private key. Claims are paused.');
    }
  }
  signerCache = {
    key,
    wallet,
    warnedKey: wallet ? '' : key,
  };
  return wallet;
}

function getOrCreateCampaign(pool) {
  const runtime = runtimeConfig(pool);
  if (runtime.budgetMicros <= 0n || runtime.durationMs <= 0) {
    throw new ApiError(500, 'The reward campaign is not configured correctly.');
  }

  const existing = getFarmCampaign(pool.id);
  if (existing) {
    // Before anyone registers, the season budget and length can follow the configured values.
    const budgetText = runtime.budgetMicros.toString();
    const endsAt = existing.starts_at + runtime.durationMs;
    const changed =
      existing.reward_budget_micros !== budgetText || existing.ends_at !== endsAt;
    if (changed && listFarmAccounts(pool.id).length === 0) {
      updateFarmCampaignSchedule(pool.id, { rewardBudgetMicros: budgetText, endsAt });
      return getFarmCampaign(pool.id);
    }
    return existing;
  }
  const now = Date.now();
  return insertFarmCampaign({
    id: pool.id,
    network: pool.network,
    issuer: pool.issuer,
    currencyCode: pool.currencyCode,
    rewardCurrency: pool.rewardCurrency,
    rewardIssuer: pool.rewardIssuer,
    rewardBudgetMicros: runtime.budgetMicros.toString(),
    startsAt: now,
    endsAt: now + runtime.durationMs,
    lastSyncAt: now,
    createdAt: new Date(now).toISOString(),
  });
}

function decimalToMicros(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0n;
  return BigInt(Math.floor(n * 1_000_000 + 1e-7));
}

function lineBalanceMicros(result, currency, peer) {
  const line = (result?.lines ?? []).find(
    (item) => item.currency === currency && item.account === peer,
  );
  return decimalToMicros(line?.balance ?? '0');
}

async function fetchPoolState(pool) {
  let info;
  try {
    info = await rpc(pool.network, 'amm_info', [
      {
        asset: { currency: 'XRP' },
        asset2: { currency: pool.currencyCode, issuer: pool.issuer },
        ledger_index: 'validated',
      },
    ]);
  } catch (error) {
    if (error.rpcCode === 'actNotFound' || error.rpcCode === 'ammNotFound') {
      throw new ApiError(404, 'The XRP / EMBER AMM pool was not found on the ledger.');
    }
    throw new ApiError(502, 'Could not read the XRP / EMBER pool from the XRP Ledger. Try again.');
  }

  const amm = info?.amm;
  if (!amm) throw new ApiError(404, 'The XRP / EMBER AMM pool was not found on the ledger.');

  const amounts = [amm.amount, amm.amount2];
  const xrpRaw = amounts.find((amount) => typeof amount === 'string');
  const tokenRaw = amounts.find(
    (amount) =>
      amount &&
      typeof amount === 'object' &&
      String(amount.currency).toUpperCase() === pool.currencyCode.toUpperCase() &&
      amount.issuer === pool.issuer,
  );
  const lp = amm.lp_token;
  if (!xrpRaw || !tokenRaw || !lp?.currency || !lp?.issuer) {
    throw new ApiError(502, 'The XRP / EMBER pool returned incomplete data. Try again.');
  }

  const xrpReserve = Number(xrpRaw) / 1_000_000;
  const tokenReserve = Number(tokenRaw.value);
  const totalLp = Number(lp.value);
  if (![xrpReserve, tokenReserve, totalLp].every(Number.isFinite) || totalLp <= 0) {
    throw new ApiError(502, 'The XRP / EMBER pool returned invalid reserves. Try again.');
  }

  return {
    ammAccount: amm.account ?? lp.issuer,
    lpCurrency: lp.currency,
    lpIssuer: lp.issuer,
    xrpReserve,
    tokenReserve,
    totalLp,
    priceXrp: tokenReserve > 0 ? xrpReserve / tokenReserve : 0,
    tvlXrp: xrpReserve * 2,
    tradingFeePercent: Number(amm.trading_fee ?? 0) / 1000,
  };
}

async function readLpBalanceMicros(pool, address, state) {
  try {
    const result = await rpc(pool.network, 'account_lines', [
      { account: address, peer: state.lpIssuer, ledger_index: 'validated', limit: 400 },
    ]);
    return lineBalanceMicros(result, state.lpCurrency, state.lpIssuer);
  } catch (error) {
    if (error.rpcCode === 'actNotFound') return 0n;
    throw new ApiError(502, 'Could not read LP token balances from the XRP Ledger. Try again.');
  }
}

async function readTokenBalanceMicros(pool, address) {
  const result = await rpc(pool.network, 'account_lines', [
    { account: address, peer: pool.rewardIssuer, ledger_index: 'validated', limit: 400 },
  ]);
  return lineBalanceMicros(result, pool.rewardCurrency, pool.rewardIssuer);
}

async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function syncCampaign(pool, campaign, state, now) {
  const accounts = listFarmAccounts(pool.id);
  const finalSyncAt = Math.max(campaign.last_sync_at, now);
  if (accounts.length === 0) {
    updateFarmCampaignLastSync(pool.id, finalSyncAt);
    return;
  }

  const balances = await mapLimit(accounts, 8, (account) =>
    readLpBalanceMicros(pool, account.address, state),
  );

  const eligible = accounts.map((account, index) => {
    const start = BigInt(account.lp_micros);
    const end = balances[index];
    return { address: account.address, balanceMicros: start < end ? start : end };
  });

  const activeStart = Math.max(campaign.last_sync_at, campaign.starts_at);
  const activeEnd = Math.min(now, campaign.ends_at);
  const elapsedMs = Math.max(0, activeEnd - activeStart);
  const allocations = allocateInterval({
    elapsedMs,
    durationMs: campaign.ends_at - campaign.starts_at,
    budgetMicros: BigInt(campaign.reward_budget_micros),
    eligible,
  });

  const updates = accounts.map((account, index) => ({
    address: account.address,
    lpMicros: balances[index],
    pendingMicros: BigInt(account.pending_micros) + (allocations.get(account.address) ?? 0n),
    lastSyncedAt: finalSyncAt,
  }));

  applyFarmSync({ campaignId: pool.id, now: finalSyncAt, updates });
}

async function fetchWalletSnapshot(pool, state, address) {
  const [infoResult, emberResult, lpResult] = await Promise.allSettled([
    rpc(pool.network, 'account_info', [{ account: address, ledger_index: 'validated' }]),
    rpc(pool.network, 'account_lines', [
      { account: address, peer: pool.rewardIssuer, ledger_index: 'validated', limit: 400 },
    ]),
    rpc(pool.network, 'account_lines', [
      { account: address, peer: state.lpIssuer, ledger_index: 'validated', limit: 400 },
    ]),
  ]);

  let xrpBalance = null;
  if (infoResult.status === 'fulfilled') {
    const drops = Number(infoResult.value?.account_data?.Balance ?? 0);
    if (Number.isFinite(drops)) xrpBalance = drops / 1_000_000;
  }

  const emberMicros =
    emberResult.status === 'fulfilled'
      ? lineBalanceMicros(emberResult.value, pool.rewardCurrency, pool.rewardIssuer)
      : 0n;
  const lpMicros =
    lpResult.status === 'fulfilled'
      ? lineBalanceMicros(lpResult.value, state.lpCurrency, state.lpIssuer)
      : 0n;

  return {
    address,
    xrpBalance,
    emberMicros,
    lpMicros,
    emberTrustLine: emberMicros > 0n || hasTrustLine(emberResult, pool.rewardCurrency, pool.rewardIssuer),
    lpTrustLine: lpMicros > 0n || hasTrustLine(lpResult, state.lpCurrency, state.lpIssuer),
  };
}

function hasTrustLine(result, currency, peer) {
  if (result.status !== 'fulfilled') return false;
  return (result.value?.lines ?? []).some(
    (line) => line.currency === currency && line.account === peer,
  );
}

async function fetchRewardWalletView(pool) {
  const wallet = getRewardWallet();
  if (!wallet) {
    return { configured: false, address: null, tokenBalance: null, ready: false };
  }
  let micros = 0n;
  try {
    micros = await readTokenBalanceMicros(pool, wallet.address);
  } catch {
    /* Show the wallet as configured but empty if its balance cannot be read. */
  }
  return {
    configured: true,
    address: wallet.address,
    tokenBalance: microsToTokenString(micros),
    ready: micros > 0n,
  };
}

function mapClaim(row) {
  if (!row) return null;
  return {
    id: row.id,
    amount: microsToTokenString(BigInt(row.amount_micros)),
    status: row.status,
    txHash: row.tx_hash ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function reconcilePendingClaims(pool, campaignId, address) {
  let pending = [];
  try {
    pending = listPendingFarmClaims(campaignId, address);
  } catch {
    return;
  }
  if (pending.length === 0) return;

  for (const claim of pending) {
    if (!claim.tx_hash) continue;
    const updatedAt = new Date().toISOString();
    try {
      const tx = await rpc(pool.network, 'tx', [{ transaction: claim.tx_hash }]);
      if (!tx.validated) continue;
      const ok = tx.meta?.TransactionResult === 'tesSUCCESS';
      finishFarmClaim(claim.id, {
        status: ok ? 'paid' : 'failed',
        txHash: claim.tx_hash,
        error: ok ? null : `On-ledger result: ${tx.meta?.TransactionResult ?? 'unknown'}`,
        updatedAt,
      });
    } catch (error) {
      if (error.rpcCode !== 'txnNotFound') continue;
      const age = Date.now() - Date.parse(claim.created_at);
      if (age > PENDING_CLAIM_TIMEOUT_MS) {
        finishFarmClaim(claim.id, {
          status: 'failed',
          txHash: null,
          error: 'The reward payment was not confirmed in time.',
          updatedAt,
        });
      }
    }
  }
}

function buildView(pool, campaign, state, accounts, address, walletSnap, rewardWallet) {
  const now = Date.now();
  const budgetMicros = BigInt(campaign.reward_budget_micros);
  const durationMs = Math.max(1, campaign.ends_at - campaign.starts_at);
  const status =
    now < campaign.starts_at ? 'upcoming' : now >= campaign.ends_at ? 'ended' : 'active';

  let registeredLpMicros = 0n;
  let totalPendingMicros = 0n;
  let totalClaimedMicros = 0n;
  for (const account of accounts) {
    registeredLpMicros += BigInt(account.lp_micros);
    totalPendingMicros += BigInt(account.pending_micros);
    totalClaimedMicros += BigInt(account.claimed_micros);
  }

  const totalLpMicros = decimalToMicros(state.totalLp);
  const dailyBudgetMicros = (budgetMicros * 86_400_000n) / BigInt(durationMs);
  const annualRewardTokens =
    (Number(budgetMicros) / 1_000_000) * ((365 * 86_400_000) / durationMs);
  const aprPercent =
    state.tvlXrp > 0 && state.priceXrp > 0
      ? ((annualRewardTokens * state.priceXrp) / state.tvlXrp) * 100
      : 0;

  let wallet = null;
  if (address && walletSnap) {
    const account = accounts.find((item) => item.address === address) ?? null;
    const registered = Boolean(account);
    const userLpMicros = BigInt(account ? account.lp_micros : walletSnap.lpMicros);
    const pendingMicros = account ? BigInt(account.pending_micros) : 0n;
    const claimedMicros = account ? BigInt(account.claimed_micros) : 0n;

    const denominator = registered ? registeredLpMicros : registeredLpMicros + userLpMicros;
    const dailyMicros =
      status === 'active' && userLpMicros > 0n && denominator > 0n
        ? (dailyBudgetMicros * userLpMicros) / denominator
        : 0n;

    wallet = {
      address,
      xrpBalance: walletSnap.xrpBalance,
      tokenBalance: microsToTokenString(walletSnap.emberMicros),
      lpBalance: microsToTokenString(userLpMicros),
      emberTrustLine: walletSnap.emberTrustLine,
      lpTrustLine: walletSnap.lpTrustLine,
      registered,
      pendingMicros: pendingMicros.toString(),
      pendingRewards: microsToTokenString(pendingMicros),
      claimedRewards: microsToTokenString(claimedMicros),
      poolSharePercent:
        totalLpMicros > 0n && userLpMicros > 0n
          ? (Number(userLpMicros) / Number(totalLpMicros)) * 100
          : 0,
      farmLpSharePercent:
        registeredLpMicros > 0n && userLpMicros > 0n
          ? (Number(userLpMicros) / Number(registeredLpMicros)) * 100
          : 0,
      estimatedDailyRewards: microsToTokenString(dailyMicros),
      minClaim: MIN_CLAIM_TOKENS,
      canClaim:
        registered &&
        pendingMicros >= MIN_CLAIM_MICROS &&
        rewardWallet.configured &&
        rewardWallet.ready &&
        walletSnap.emberTrustLine,
      claims: registered
        ? listFarmClaims(pool.id, address, 6).map(mapClaim).filter(Boolean)
        : [],
    };
  }

  return {
    pool: {
      id: pool.id,
      network: pool.network,
      issuer: pool.issuer,
      name: pool.name,
      ticker: pool.ticker,
      currencyCode: pool.currencyCode,
      rewardTicker: pool.rewardTicker,
      rewardCurrency: pool.rewardCurrency,
      rewardIssuer: pool.rewardIssuer,
      tokenTrustLimit: pool.tokenTrustLimit ?? '1000000000',
      ammAccount: state.ammAccount,
      lpCurrency: state.lpCurrency,
      lpIssuer: state.lpIssuer,
      xrpReserve: state.xrpReserve,
      tokenReserve: state.tokenReserve,
      priceXrp: state.priceXrp,
      totalLp: state.totalLp,
      tradingFeePercent: state.tradingFeePercent,
      tvlXrp: state.tvlXrp,
    },
    campaign: {
      id: campaign.id,
      season: pool.season ?? 1,
      status,
      startsAt: new Date(campaign.starts_at).toISOString(),
      endsAt: new Date(campaign.ends_at).toISOString(),
      lastSyncAt: new Date(campaign.last_sync_at).toISOString(),
      rewardBudget: microsToTokenString(budgetMicros),
      rewardBudgetMicros: budgetMicros.toString(),
      emissionPerDay: microsToTokenString(dailyBudgetMicros),
      minClaim: MIN_CLAIM_TOKENS,
      aprPercent,
      registeredFarmers: accounts.length,
      registeredLp: microsToTokenString(registeredLpMicros),
      totalPending: microsToTokenString(totalPendingMicros),
      totalClaimed: microsToTokenString(totalClaimedMicros),
      rewardWallet,
    },
    wallet,
  };
}

/** Read the pool, sync the reward ledger, and return the page view. */
export async function refreshFarm(poolId, { network, address, force = false } = {}) {
  return withFarmLock(async () => {
    const pool = getPoolForNetwork(poolId, network);
    const cleanAddress = address ? String(address).trim() : null;
    if (cleanAddress && !isAddress(cleanAddress)) {
      throw new ApiError(400, 'Enter a valid XRPL address.');
    }

    let campaign = getOrCreateCampaign(pool);
    if (cleanAddress) await reconcilePendingClaims(pool, campaign.id, cleanAddress);

    const state = await fetchPoolState(pool);
    const now = Date.now();
    if (force || now - campaign.last_sync_at >= SYNC_FRESH_MS) {
      await syncCampaign(pool, campaign, state, now);
      campaign = getFarmCampaign(pool.id);
    }

    const accounts = listFarmAccounts(pool.id);
    const rewardWallet = await fetchRewardWalletView(pool);
    const walletSnap = cleanAddress
      ? await fetchWalletSnapshot(pool, state, cleanAddress)
      : null;
    return buildView(pool, campaign, state, accounts, cleanAddress, walletSnap, rewardWallet);
  });
}

/** Register a wallet that already holds LP tokens. It does not move the LP tokens. */
export async function registerFarm(poolId, { network, address }) {
  return withFarmLock(async () => {
    const pool = getPoolForNetwork(poolId, network);
    if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');

    let campaign = getOrCreateCampaign(pool);
    const state = await fetchPoolState(pool);
    await syncCampaign(pool, campaign, state, Date.now());
    campaign = getFarmCampaign(pool.id);

    if (!getFarmAccount(pool.id, address)) {
      if (Date.now() >= campaign.ends_at) {
        throw new ApiError(422, 'This reward season has ended. Claims for past rewards stay open.');
      }
      const lpMicros = await readLpBalanceMicros(pool, address, state);
      if (lpMicros <= 0n) {
        throw new ApiError(
          422,
          `Add liquidity to the XRP / ${pool.ticker} pool before you start earning.`,
        );
      }
      const now = Date.now();
      insertFarmAccount({
        campaignId: pool.id,
        network: pool.network,
        address,
        lpMicros: lpMicros.toString(),
        pendingMicros: '0',
        claimedMicros: '0',
        registeredAt: now,
        lastSyncedAt: now,
      });
      updateFarmCampaignLastSync(pool.id, now);
      campaign = getFarmCampaign(pool.id);
    }

    const accounts = listFarmAccounts(pool.id);
    const rewardWallet = await fetchRewardWalletView(pool);
    const walletSnap = await fetchWalletSnapshot(pool, state, address);
    return buildView(pool, campaign, state, accounts, address, walletSnap, rewardWallet);
  });
}

async function sendRewardPayment(pool, to, amountMicros) {
  const signer = getRewardWallet();
  if (!signer) throw new Error('The farm reward wallet is not configured.');

  const net = NETWORK_MAP[pool.network];
  const client = new Client(net.wss);
  await client.connect();
  try {
    const prepared = await client.autofill({
      TransactionType: 'Payment',
      Account: signer.address,
      Destination: to,
      Amount: {
        currency: pool.rewardCurrency,
        issuer: pool.rewardIssuer,
        value: microsToIssuedValue(amountMicros),
      },
    });
    if (prepared.LastLedgerSequence != null) {
      prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
    }
    const signed = signer.sign(prepared);

    let response;
    try {
      response = await client.submitAndWait(signed.tx_blob, { failHard: true });
    } catch (error) {
      const codeText = String(
        error?.data?.engine_result ?? error?.data?.error ?? error?.message ?? '',
      );
      const rejected = /^(tec|tel|tem|tef)|Transaction failed|Invalid|malformed/i.test(codeText);
      if (!rejected) {
        try {
          const tx = await rpc(pool.network, 'tx', [{ transaction: signed.hash }]);
          if (tx.validated && tx.meta?.TransactionResult === 'tesSUCCESS') return signed.hash;
          if (tx.validated) {
            throw new Error(
              `Transaction failed on-ledger with ${tx.meta?.TransactionResult ?? 'an error'}.`,
            );
          }
        } catch (lookupError) {
          if (lookupError?.rpcCode === 'txnNotFound') {
            const pending = new Error('The reward payment is waiting for confirmation.');
            pending.pendingTxHash = signed.hash;
            throw pending;
          }
          if (/failed on-ledger/i.test(String(lookupError?.message ?? ''))) throw lookupError;
        }
      }
      throw error;
    }

    const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
    if (code !== 'tesSUCCESS') {
      throw new Error(`Transaction failed on-ledger with ${code ?? 'an error'}.`);
    }
    return response.result?.hash ?? signed.hash;
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore disconnect errors */
    }
  }
}

/** Reserve pending rewards and pay them from the farm reward wallet. */
export async function claimFarm(poolId, { network, address }) {
  const prepared = await withFarmLock(async () => {
    const pool = getPoolForNetwork(poolId, network);
    if (!isAddress(address)) throw new ApiError(400, 'Enter a valid XRPL address.');

    let campaign = getOrCreateCampaign(pool);
    await reconcilePendingClaims(pool, campaign.id, address);
    const state = await fetchPoolState(pool);
    await syncCampaign(pool, campaign, state, Date.now());
    campaign = getFarmCampaign(pool.id);
    if (!campaign) throw new ApiError(500, 'The reward campaign was not found.');

    const account = getFarmAccount(pool.id, address);
    if (!account) {
      throw new ApiError(422, 'Start earning first. This wallet is not registered for the farm.');
    }

    const pendingMicros = BigInt(account.pending_micros);
    if (pendingMicros < MIN_CLAIM_MICROS) {
      throw new ApiError(
        422,
        `You need at least ${MIN_CLAIM_TOKENS} ${pool.rewardTicker} to claim. Your rewards stay in your balance.`,
      );
    }

    const signer = getRewardWallet();
    if (!signer) {
      throw new ApiError(
        503,
        'The farm reward wallet is not set up yet. Your rewards are safe in your balance.',
      );
    }

    const walletSnap = await fetchWalletSnapshot(pool, state, address);
    if (!walletSnap.emberTrustLine) {
      throw new ApiError(
        422,
        `Add a ${pool.rewardTicker} trust line to your wallet before you claim.`,
      );
    }

    let rewardWalletBalance = null;
    try {
      rewardWalletBalance = await readTokenBalanceMicros(pool, signer.address);
    } catch {
      /* If the balance cannot be read, let the ledger decide during payment. */
    }
    if (rewardWalletBalance !== null && rewardWalletBalance < pendingMicros) {
      throw new ApiError(
        503,
        `The farm reward wallet does not have enough ${pool.rewardTicker} right now. Try again later.`,
      );
    }

    const reserved = reserveFarmClaim({
      id: crypto.randomUUID(),
      campaignId: pool.id,
      network: pool.network,
      address,
      amountMicros: pendingMicros,
      createdAt: new Date().toISOString(),
    });
    if (reserved.error || !reserved.claim) {
      throw new ApiError(409, 'Your claimable balance changed. Refresh and try again.');
    }
    return { pool, claim: reserved.claim, amountMicros: pendingMicros };
  });

  let txHash;
  try {
    txHash = await sendRewardPayment(prepared.pool, address, prepared.amountMicros);
  } catch (error) {
    const message = String(error?.message ?? 'Reward payment failed.').slice(0, 300);
    if (error?.pendingTxHash) {
      finishFarmClaim(prepared.claim.id, {
        status: 'pending',
        txHash: error.pendingTxHash,
        error: null,
        updatedAt: new Date().toISOString(),
      });
      throw new ApiError(
        504,
        'The reward payment is sent and waiting for the ledger to confirm it. Refresh in a moment.',
      );
    }
    finishFarmClaim(prepared.claim.id, {
      status: 'failed',
      txHash: null,
      error: message,
      updatedAt: new Date().toISOString(),
    });
    throw new ApiError(
      502,
      `The reward payment did not go through. Your ${prepared.pool.rewardTicker} is back in your claimable balance.`,
    );
  }

  finishFarmClaim(prepared.claim.id, {
    status: 'paid',
    txHash,
    error: null,
    updatedAt: new Date().toISOString(),
  });
  return {
    claim: mapClaim(getFarmClaim(prepared.claim.id)),
    ticker: prepared.pool.rewardTicker,
  };
}

/** Sync every farm once per minute. Safe to call more than once. */
export function startFarmWorker() {
  if (farmWorkerStarted) return;
  farmWorkerStarted = true;

  const tick = async () => {
    for (const pool of POOLS) {
      try {
        await refreshFarm(pool.id, { network: pool.network, force: false });
      } catch (error) {
        console.error(`[farm] sync failed for ${pool.id}:`, error?.message ?? error);
      }
    }
  };

  const timer = setInterval(() => void tick(), 60_000);
  if (typeof timer.unref === 'function') timer.unref();
  void tick();
}
