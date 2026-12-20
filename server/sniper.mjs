/**
 * Ember sniper.
 *
 * Each Telegram user has a sniper wallet per network. When the user launches a
 * token, that wallet buys the new token right after its AMM pool is created.
 * The buy is sent before the issuer and LP lock steps, so it is the first buy.
 *
 * Config:
 * - EMBER_SNIPER_ENABLED (or EMBER_SNIPER_ENABLED_<NETWORK>) = false to turn it off. On by default.
 * - EMBER_SNIPER_BUY_XRP (or EMBER_SNIPER_BUY_XRP_<NETWORK>) = default XRP spent per launch. Default: 1.
 * - Each user can change their buy amount in the bot with /sniper <amount>.
 * - The sniper wallet must hold enough XRP to buy and to keep the trust line reserve.
 */
import crypto from 'node:crypto';
import { Wallet } from 'xrpl';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { NETWORK_MAP, dropsToXrpString, isNetwork } from './config.mjs';
import {
  getSetting,
  getSniperWallet,
  insertSniperTrade,
  insertSniperWallet,
  setSetting,
} from './db.mjs';
import { decryptSecret, encryptSecret } from './vault.mjs';

const DEFAULT_BUY_XRP = '1';
const MIN_BUY_XRP = 0.01;
const MAX_BUY_XRP = 100_000;

// tfSell (sell all TakerGets) + tfImmediateOrCancel (no resting offer).
const FLAGS_SELL_IOC = 0x00080000 | 0x00020000;
const TRUST_LIMIT = '1000000000000000';
// Smallest token amount. With tfSell it is only a minimum; the offer takes the market rate.
const MIN_TAKER_PAYS = '0.000001';
const FEE_BUFFER_DROPS = 200_000n;

function envValue(network, name) {
  const specific = process.env[`${name}_${String(network).toUpperCase()}`];
  const shared = process.env[name];
  const value = (specific ?? shared ?? '').trim();
  return value || null;
}

export function isSniperEnabled(network) {
  if (!isNetwork(network)) return false;
  const value = envValue(network, 'EMBER_SNIPER_ENABLED');
  if (!value) return true;
  return !['0', 'false', 'off', 'no'].includes(value.toLowerCase());
}

export function xrpToDrops(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export function parseSniperBuyXrp(value) {
  const raw = String(value ?? '').trim();
  const drops = xrpToDrops(raw);
  if (drops === null) return null;
  const xrp = Number(raw);
  if (!Number.isFinite(xrp) || xrp < MIN_BUY_XRP || xrp > MAX_BUY_XRP) return null;
  return dropsToXrpString(drops);
}

export function getSniperBuyXrp(telegramUserId, network) {
  const stored = getSetting(`sniper_buy_xrp_${network}_${telegramUserId}`);
  const env = envValue(network, 'EMBER_SNIPER_BUY_XRP');
  const parsed = parseSniperBuyXrp(stored ?? env ?? DEFAULT_BUY_XRP);
  return parsed ?? DEFAULT_BUY_XRP;
}

export function setSniperBuyXrp(telegramUserId, network, value) {
  const parsed = parseSniperBuyXrp(value);
  if (!parsed) return null;
  setSetting(`sniper_buy_xrp_${network}_${telegramUserId}`, parsed);
  return parsed;
}

function walletFromSecret(secret) {
  const clean = String(secret ?? '').trim();
  const words = clean.split(/\s+/);
  return words.length >= 12 ? Wallet.fromMnemonic(words.join(' ').toLowerCase()) : Wallet.fromSeed(clean);
}

export function ensureSniperWallet(telegramUserId, network) {
  if (!isNetwork(network)) throw new Error(`Unknown network: ${network}`);
  let row = getSniperWallet(telegramUserId, network);
  if (!row) {
    const mnemonic = generateMnemonic(wordlist, 128);
    const wallet = Wallet.fromMnemonic(mnemonic);
    row = insertSniperWallet({
      telegramUserId,
      network,
      address: wallet.classicAddress,
      encryptedSeed: encryptSecret(mnemonic),
      createdAt: new Date().toISOString(),
    });
    console.log(`[sniper] created ${network} sniper wallet for user ${telegramUserId}: ${wallet.classicAddress}`);
  }
  return row;
}

export function sniperWalletFor(telegramUserId, network) {
  return walletFromSecret(decryptSecret(ensureSniperWallet(telegramUserId, network).encrypted_seed));
}

/** The user's sniper wallet address, 12-word phrase and private key. */
export function sniperWalletBackup(telegramUserId, network) {
  const secret = decryptSecret(ensureSniperWallet(telegramUserId, network).encrypted_seed).trim();
  const wallet = walletFromSecret(secret);
  const words = secret.split(/\s+/);
  return {
    address: wallet.classicAddress,
    phrase: words.length >= 12 ? words.join(' ').toLowerCase() : null,
    privateKey: wallet.privateKey,
  };
}

export function recordSniperTrade({ network, issuer, ticker, address, txHash, xrpDrops, tokens, status, error }) {
  try {
    insertSniperTrade({
      id: crypto.randomUUID(),
      network,
      issuer,
      ticker,
      address,
      txHash,
      xrpDrops,
      tokens,
      status,
      error,
      createdAt: new Date().toISOString(),
    });
  } catch (logError) {
    console.error('[sniper] could not save trade:', logError?.message ?? logError);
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

async function submit(client, wallet, tx) {
  const maxAttempts = 3;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
    try {
      const prepared = await client.autofill({ ...tx, Account: wallet.address });
      if (prepared.Fee != null) {
        prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
      }
      if (prepared.LastLedgerSequence != null) {
        prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
      }
      const signed = wallet.sign(prepared);
      const response = await client.submitAndWait(signed.tx_blob, { failHard: true });
      const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
      if (code !== 'tesSUCCESS') {
        const detail = response.result?.engine_result_message ?? '';
        throw new Error(
          `Sniper transaction failed with ${code ?? 'an unknown error'}${detail ? `: ${detail}` : ''}.`,
        );
      }
      return response.result?.hash ?? signed.hash;
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      const retryable = /telCAN_NOT_QUEUE|greater than the transaction's LastLedgerSequence|txnNotFound|not validated in time|timeout/i.test(
        message,
      );
      if (!retryable || attempt === maxAttempts - 1) throw error;
    }
  }
  throw lastError;
}

async function fundedSniperWallet(client, telegramUserId, network) {
  const wallet = sniperWalletFor(telegramUserId, network);
  const info = await accountInfo(client, wallet.address);
  if (!info) {
    throw new Error(
      `Your sniper wallet ${wallet.address} is not funded. Send XRP to it on ${NETWORK_MAP[network].label} to enable sniping.`,
    );
  }
  return { wallet, info };
}

/**
 * Open the sniper trust line for the new token. This must happen before the
 * buy, and it is safe to do before the pool exists.
 */
export async function sniperTrustLine(client, { telegramUserId, network, issuer, currencyCode }) {
  const { wallet } = await fundedSniperWallet(client, telegramUserId, network);
  const hash = await submit(client, wallet, {
    TransactionType: 'TrustSet',
    LimitAmount: { currency: currencyCode, issuer, value: TRUST_LIMIT },
  });
  return { address: wallet.address, hash };
}

/**
 * Send the first buy of the new pool. The offer sells the full sniper buy
 * amount of XRP at the AMM market rate and never rests on the order book.
 */
export async function sniperFirstBuy(client, { telegramUserId, network, issuer, currencyCode }) {
  const { wallet, info } = await fundedSniperWallet(client, telegramUserId, network);
  const buyXrp = getSniperBuyXrp(telegramUserId, network);
  const buyDrops = xrpToDrops(buyXrp);
  const balance = BigInt(info.Balance ?? '0');
  const ownerCount = BigInt(info.OwnerCount ?? 0);
  const { base, inc } = await readReserves(client);
  const needed = base + ownerCount * inc + buyDrops + FEE_BUFFER_DROPS;
  if (balance < needed) {
    throw new Error(
      `Your sniper wallet ${wallet.address} needs at least ${dropsToXrpString(needed)} XRP. It has ${dropsToXrpString(balance)} XRP.`,
    );
  }
  const hash = await submit(client, wallet, {
    TransactionType: 'OfferCreate',
    TakerGets: buyDrops.toString(),
    TakerPays: { currency: currencyCode, issuer, value: MIN_TAKER_PAYS },
    Flags: FLAGS_SELL_IOC,
  });
  let tokens = null;
  try {
    const lines = await client.request({ command: 'account_lines', account: wallet.address, peer: issuer });
    const line = (lines.result?.lines ?? []).find(
      (item) => item.currency === currencyCode && item.account === issuer,
    );
    tokens = line?.balance ?? null;
  } catch {
    tokens = null;
  }
  return {
    ok: true,
    address: wallet.address,
    txHash: hash,
    buyXrp,
    xrpDrops: buyDrops.toString(),
    tokens,
  };
}

export async function sniperStatus(telegramUserId, network, getBalanceDrops) {
  const row = ensureSniperWallet(telegramUserId, network);
  const enabled = isSniperEnabled(network);
  const buyXrp = getSniperBuyXrp(telegramUserId, network);
  let balanceDrops = 0n;
  let exists = false;
  try {
    balanceDrops = await getBalanceDrops(network, row.address);
    exists = balanceDrops > 0n;
  } catch {
    /* balance is best-effort */
  }
  return { enabled, address: row.address, buyXrp, exists, balanceDrops };
}
