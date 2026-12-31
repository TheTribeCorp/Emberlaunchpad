/**
 * Ember Telegram bot.
 *
 * Everything a launcher needs happens in one private Telegram chat:
 * - create an XRPL wallet (12-word phrase and private key shown once; the server does not store the key)
 * - fund it from an external funding page link
 * - launch a token with the 20% launch fee on pool liquidity
 * - view and edit token metadata
 *
 * Run:  TELEGRAM_BOT_TOKEN=... npm run bot
 */
import crypto from 'node:crypto';
import { Wallet, Client } from 'xrpl';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import {
  DB_PATH,
  DEV_TRADE_FEE_PERCENT,
  LAUNCH_DOMAIN,
  LAUNCH_FEE_PERCENT,
  MAX_TRADING_FEE_PERCENT,
  NETWORKS,
  NETWORK_MAP,
  PRESALE_FEE_DROPS,
  PRESALE_GO_LIVE_DELAY_SECONDS,
  PRESALE_LOCK_DAYS,
  PRESALE_MAX_DEV_PERCENT,
  PRESALE_MAX_DURATION_HOURS,
  PRESALE_MIN_CONTRIBUTION_DROPS,
  PRESALE_MIN_DURATION_HOURS,
  dropsToXrpString,
  isAddress,
  isNetwork,
  launchFeeDrops,
  normalizeUrl,
  parseLiquidity,
  tierMaxDevPercent,
} from './config.mjs';
import {
  clearBotWalletSeed,
  expireFundRequests,
  expirePendingFundRequestsForUser,
  getBotSession,
  getBotWallet,
  getDevClaim,
  getDevClaimByTokenId,
  getDevEscrow,
  getExternalTokenAlias,
  getExternalTokenId,
  getFeeTotals,
  getFundRequest,
  getPresale,
  getSetting,
  getToken,
  getTokenById,
  insertAsset,
  insertBotWallet,
  insertDevClaim,
  insertDevEscrow,
  saveBotWallet,
  saveBotWalletPassword,
  insertFundRequest,
  insertToken,
  saveExternalTokenAlias,
  listDevClaimsByOwner,
  listDevEarningsByOwner,
  listDevEscrowsByUser,
  listPresaleContributionsByUser,
  listPresales,
  listPendingDevEscrows,
  listPendingFundRequests,
  listTokens,
  listTokensByOwner,
  markFundRequestFunded,
  markFundRequestNotified,
  presaleStats,
  setBotSession,
  setSetting,
  updateDevClaim,
  updateDevEscrow,
  updateTokenMeta,
} from './db.mjs';
import { getFeeInfo } from './fees.mjs';
import { TOML_REGISTRY_ENABLED, syncAllTokensToRegistry, syncMissingTokensToRegistry, syncTokenToRegistrySafe } from './toml-registry.mjs';
import { isSniperEnabled, setSniperBuyXrp, sniperStatus, sniperWalletBackup } from './sniper.mjs';
import {
  MAX_BUY_XRP,
  MIN_BUY_XRP,
  autoSlippagePercent,
  ammSummary,
  buyToken,
  resolveSlippage,
  sellToken,
  tokenPosition,
} from './trade.mjs';
import {
  ESCROW_CANCEL_WINDOW_SECONDS,
  TOKEN_ESCROW_FLAG_MESSAGE,
  createTokenEscrow,
  finishTokenEscrow,
  issuerAllowsTokenEscrow,
} from './escrow.mjs';
import { listingChatId, postTokenListing } from './channel.mjs';
import { decryptSecret, decryptWithPassword, encryptSecret, encryptWithPassword } from './vault.mjs';
import { getAccountBalanceDrops, rpc, verifyFeePaymentOnChain, verifyLaunchOnChain } from './chain.mjs';
import {
  DEFAULT_TRADING_FEE,
  ServerLaunchError,
  estimateServerLaunch,
  executeServerLaunch,
  getLaunchReserves,
  splitSupply,
} from './launch-server.mjs';
import {
  contributeToPresale,
  createPresaleFromWallet,
  parseContributionDrops,
  presaleSetupInfo,
  processPresales,
  splitPresaleSupply,
} from './presale.mjs';

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
if (!TOKEN) {
  console.error(
    'TELEGRAM_BOT_TOKEN is not set.\n' +
      '1. Open @BotFather in Telegram and send /newbot.\n' +
      '2. Copy the bot token.\n' +
      '3. Save it as a project secret named TELEGRAM_BOT_TOKEN, then run: npm run bot',
  );
  process.exit(1);
}

const API_BASE = (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/$/, '');
const DEFAULT_NETWORK = isNetwork(process.env.EMBER_BOT_NETWORK) ? process.env.EMBER_BOT_NETWORK : 'testnet';
const FUND_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

let running = true;
let botInfo = null;
let watching = false;

/* ---------- Telegram API ---------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tg(method, payload = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetch(`${API_BASE}/bot${TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        // Long polling waits 25 s for updates. Cut a hung request so the loop can retry.
        signal: AbortSignal.timeout(method === 'getUpdates' ? 45_000 : 30_000),
      });
    } catch (error) {
      throw new Error(`Telegram API is unreachable: ${error.message}`);
    }
    const json = await response.json().catch(() => null);
    if (response.ok && json?.ok) return json.result;
    const code = json?.error_code ?? response.status;
    const description = json?.description ?? `HTTP ${response.status}`;
    if (code === 429 && attempt === 0) {
      const wait = Math.min(30, Number(json?.parameters?.retry_after ?? 3));
      await sleep(wait * 1000);
      continue;
    }
    const error = new Error(`Telegram ${method} failed: ${description}`);
    error.code = code;
    error.description = description;
    throw error;
  }
  return null;
}

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const btn = (text, data) => ({ text, callback_data: data });
const urlBtn = (text, url) => ({ text, url });

async function sendMessage(chatId, text, keyboard, extra = {}) {
  const payload = {
    chat_id: chatId,
    text: String(text).slice(0, 4096),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...extra,
  };
  if (keyboard && keyboard.length) payload.reply_markup = { inline_keyboard: keyboard };
  try {
    return await tg('sendMessage', payload);
  } catch (error) {
    // If HTML parsing fails for any reason, fall back to plain text.
    if (/parse|entity/i.test(error.description ?? '')) {
      const plain = { ...payload, parse_mode: undefined, text: String(text).replace(/<[^>]+>/g, '').slice(0, 4096) };
      return tg('sendMessage', plain);
    }
    throw error;
  }
}

async function editMessage(chatId, messageId, text, keyboard) {
  if (!messageId) return false;
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text: String(text).slice(0, 4096),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  };
  if (keyboard && keyboard.length) payload.reply_markup = { inline_keyboard: keyboard };
  try {
    await tg('editMessageText', payload);
    return true;
  } catch (error) {
    if (/not modified/i.test(error.description ?? '')) return true;
    return false;
  }
}

async function answerCallback(id, text, showAlert = false) {
  try {
    await tg('answerCallbackQuery', {
      callback_query_id: id,
      ...(text ? { text: String(text).slice(0, 200), show_alert: showAlert } : {}),
    });
  } catch {
    /* ignore expired callback queries */
  }
}

async function downloadTelegramFile(fileId) {
  const file = await tg('getFile', { file_id: fileId });
  if (!file?.file_path) throw new Error('Telegram did not return the file path.');
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`${API_BASE}/file/bot${TOKEN}/${file.file_path}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_IMAGE_BYTES) {
        throw new Error('Image is too large. Send an image up to 10 MB.');
      }
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(700 * (attempt + 1));
    }
  }
  console.error('[bot] image download failed:', lastError?.message ?? lastError);
  throw new Error('Could not download the image from Telegram. Send the image again.');
}

function imageMime(buffer) {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length > 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/* ---------- Formatting ---------- */

function fmtXrp(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function fmtDrops(drops) {
  return fmtXrp(dropsToXrpString(drops));
}

function fmtToken(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function fmtAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function fmtUnix(value) {
  const ms = Number(value) * 1000;
  if (!Number.isFinite(ms)) return '—';
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function fmtPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return `${Number(n.toFixed(2))}%`;
}

/** Parse a UTC release time written as YYYY-MM-DD HH:MM[:SS]. */
function parseReleaseTime(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? 0),
  );
  if (!Number.isFinite(ms)) return null;
  if (ms <= Date.now() + 2000) return null;
  return new Date(ms).toISOString();
}

function parseTokenAmount(raw) {
  const clean = String(raw ?? '').trim().replace(/,/g, '');
  if (!/^\d{1,18}(\.\d{1,12})?$/.test(clean)) return null;
  const value = Number(clean);
  if (!Number.isFinite(value) || value <= 0) return null;
  return { raw: clean, value };
}

/** Parse an AMM trading fee percent from 0% to 1% (up to 3 decimals). */
function parseTradingFeePercent(raw) {
  const clean = String(raw ?? '').trim().replace(/%$/, '');
  if (!/^\d(\.\d{1,3})?$/.test(clean)) return null;
  const percent = Number(clean);
  if (!Number.isFinite(percent) || percent < 0 || percent > MAX_TRADING_FEE_PERCENT) return null;
  return { percent, units: Math.round(percent * 1000) };
}

function shortAddr(address) {
  if (!address) return '';
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function explorerAccount(network, address) {
  return `${NETWORK_MAP[network].explorer}/accounts/${address}`;
}

function explorerTx(network, hash) {
  return `${NETWORK_MAP[network].explorer}/transactions/${hash}`;
}

/* ---------- Session ---------- */

function loadSession(userId) {
  const saved = getBotSession(userId);
  const network = isNetwork(saved?.network) ? saved.network : DEFAULT_NETWORK;
  return { state: 'idle', ...(saved ?? {}), network };
}

function saveSession(userId, session) {
  setBotSession(userId, session, new Date().toISOString());
}

function resetSession(userId, network) {
  const session = { state: 'idle', network: network ?? loadSession(userId).network };
  saveSession(userId, session);
  return session;
}

/* ---------- Wallet ---------- */

function walletFromSecretValue(secret) {
  const clean = String(secret ?? '').trim();
  if (clean.startsWith('key:')) {
    const [, publicKey, privateKey] = clean.split(':');
    return new Wallet(publicKey, privateKey);
  }
  const words = clean.split(/\s+/);
  if (words.length >= 12) {
    return Wallet.fromMnemonic(words.join(' ').toLowerCase());
  }
  return Wallet.fromSeed(clean);
}

// Wallet keys are kept in RAM only, never in the database. The user keeps a copy.
const KEY_MEMORY_TTL_MS = 30 * 60 * 1000;
const memoryKeys = new Map();

function keySlot(userId, network) {
  return `${userId}:${network}`;
}

function rememberKey(userId, network, secret) {
  memoryKeys.set(keySlot(String(userId), network), {
    secret: String(secret),
    expiresAt: Date.now() + KEY_MEMORY_TTL_MS,
  });
}

function recallKey(userId, network) {
  const slot = keySlot(String(userId), network);
  const entry = memoryKeys.get(slot);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    memoryKeys.delete(slot);
    return null;
  }
  entry.expiresAt = Date.now() + KEY_MEMORY_TTL_MS;
  return entry.secret;
}

function forgetKey(userId, network) {
  memoryKeys.delete(keySlot(String(userId), network));
}

const launchResumeStates = new Map();
function rememberLaunchResume(userId, network, state) {
  launchResumeStates.set(`${userId}:${network}`, { ...state });
  try {
    const session = loadSession(userId);
    if (!session.launch) session.launch = {};
    session.launch.resume = {
      completedSteps: state.completedSteps,
      txs: state.txs,
      escrowMeta: state.escrowMeta,
      ammCreateHash: state.ammCreateHash,
      sniper: state.sniper,
      claimCondition: state.claimCondition ? encryptSecret(state.claimCondition) : null,
      claimFulfillment: state.claimFulfillment ? encryptSecret(state.claimFulfillment) : null,
      claimMeta: state.claimMeta ?? null,
      issuerSeed: encryptSecret(state.issuerSeed),
      poolSeed: encryptSecret(state.poolSeed),
    };
    saveSession(userId, session);
  } catch {
    /* ignore */
  }
}
function recallLaunchResume(userId, network) {
  const slot = `${userId}:${network}`;
  const mem = launchResumeStates.get(slot);
  if (mem) return mem;
  try {
    const session = loadSession(userId);
    const r = session?.launch?.resume;
    if (!r) return null;
    const state = {
      completedSteps: r.completedSteps,
      txs: r.txs,
      escrowMeta: r.escrowMeta,
      ammCreateHash: r.ammCreateHash,
      sniper: r.sniper,
      claimCondition: r.claimCondition ? decryptSecret(r.claimCondition) : null,
      claimFulfillment: r.claimFulfillment ? decryptSecret(r.claimFulfillment) : null,
      claimMeta: r.claimMeta ?? null,
      issuerSeed: decryptSecret(r.issuerSeed),
      poolSeed: decryptSecret(r.poolSeed),
    };
    launchResumeStates.set(slot, state);
    return state;
  } catch {
    return null;
  }
}
function forgetLaunchResume(userId, network) {
  launchResumeStates.delete(`${userId}:${network}`);
  try {
    const session = loadSession(userId);
    if (session?.launch?.resume) {
      delete session.launch.resume;
      saveSession(userId, session);
    }
  } catch {
    /* ignore */
  }
}

function ensureWallet(userId, network) {
  let row = getBotWallet(userId, network);
  if (!row) {
    const mnemonic = generateMnemonic(wordlist, 128);
    const wallet = Wallet.fromMnemonic(mnemonic);
    row = insertBotWallet({
      telegramUserId: userId,
      network,
      address: wallet.classicAddress,
      encryptedSeed: '',
      createdAt: new Date().toISOString(),
    });
    rememberKey(userId, network, mnemonic);
  }
  return row;
}

/** Old wallets may have an encrypted key copy on the server. New wallets do not. */
function hasStoredKey(row) {
  return Boolean(row?.encrypted_seed && String(row.encrypted_seed).trim());
}

/** The wallet secret from the old server copy or from RAM. Never written by new flows. */
function secretForRow(row) {
  if (!row) return null;
  if (hasStoredKey(row)) {
    try {
      return decryptSecret(row.encrypted_seed);
    } catch {
      /* fall through to RAM */
    }
  }
  return recallKey(row.telegram_user_id, row.network);
}

function walletFromRow(row) {
  const secret = secretForRow(row);
  return secret ? walletFromSecretValue(secret) : null;
}

function hasPassword(row) {
  return Boolean(row?.protected_seed && String(row.protected_seed).trim());
}

function walletBackup(row) {
  const secret = secretForRow(row);
  if (!secret) return null;
  const wallet = walletFromSecretValue(secret);
  const words = secret.split(/\s+/);
  const phrase = words.length >= 12 ? words.join(' ') : null;
  return {
    address: wallet.classicAddress,
    phrase,
    privateKey: wallet.privateKey,
    storedOnServer: hasStoredKey(row),
  };
}

async function walletFromSecretInput(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) throw new Error('Send a seed phrase or private key.');
  const words = clean.split(/\s+/);
  if (words.length >= 12) {
    if (words.length > 24) throw new Error('Seed phrases have 12 to 24 words.');
    const mnemonic = words.join(' ').toLowerCase();
    return { wallet: Wallet.fromMnemonic(mnemonic), secret: mnemonic };
  }
  if (/^s[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(clean)) {
    return { wallet: Wallet.fromSeed(clean), secret: clean };
  }
  if (/^ED[0-9a-fA-F]{64}$/i.test(clean)) {
    const { ed25519 } = await import('@noble/curves/ed25519.js');
    const publicKey = `ED${Buffer.from(ed25519.getPublicKey(Buffer.from(clean.slice(2), 'hex'))).toString('hex').toUpperCase()}`;
    const privateKey = clean.toUpperCase();
    return { wallet: new Wallet(publicKey, privateKey), secret: `key:${publicKey}:${privateKey}` };
  }
  if (/^[0-9a-fA-F]{64}$/i.test(clean)) {
    const { secp256k1 } = await import('@noble/curves/secp256k1.js');
    const publicKey = Buffer.from(secp256k1.getPublicKey(Buffer.from(clean, 'hex'), true)).toString('hex').toUpperCase();
    const privateKey = `00${clean.toUpperCase()}`;
    return { wallet: new Wallet(publicKey, privateKey), secret: `key:${publicKey}:${privateKey}` };
  }
  try {
    return { wallet: Wallet.fromSecret(clean), secret: clean };
  } catch {
    throw new Error('That key is not a valid seed phrase or private key.');
  }
}

async function getAccountState(network, address) {
  try {
    const info = await rpc(network, 'account_info', [{ account: address, ledger_index: 'validated' }]);
    return {
      exists: true,
      balanceDrops: BigInt(info.account_data?.Balance ?? '0'),
      ownerCount: BigInt(info.account_data?.OwnerCount ?? 0),
    };
  } catch (error) {
    if (error.rpcCode === 'actNotFound') return { exists: false, balanceDrops: 0n, ownerCount: 0n };
    throw error;
  }
}

/* ---------- Keyboards ---------- */

function mainMenu(userId, network) {
  const hasWallet = Boolean(getBotWallet(userId, network));
  return [
    [btn(hasWallet ? 'My wallet' : 'Create wallet', 'menu:wallet'), btn('Launch token', 'menu:launch')],
    [btn('Fund wallet', 'menu:fund'), btn('My tokens', 'menu:tokens')],
    [btn('Trade', 'menu:trade'), btn('Sniper', 'menu:sniper')],
    [btn('Earnings', 'menu:earnings'), btn('Escrows', 'menu:escrow')],
    [btn('Presales', 'menu:presales'), btn('Fees', 'menu:fees')],
    [btn(`Network: ${NETWORK_MAP[network].label}`, 'menu:network'), btn('Help', 'menu:help')],
  ];
}

function cancelRow(data = 'flow:cancel', label = 'Cancel') {
  return [btn(label, data)];
}

/* ---------- Main menu, help, network ---------- */

async function sendMainMenu(chatId, userId, network, prefix = '') {
  const wallet = getBotWallet(userId, network);
  const text =
    `${prefix ? `${prefix}\n\n` : ''}<b>Ember on XRPL</b>\n` +
    'Launch a token from Telegram. LP is locked and the issuer and LP keys are burned at launch.\n\n' +
    `Network: <b>${NETWORK_MAP[network].label}</b>\n` +
    `Wallet: ${wallet ? `<code>${wallet.address}</code>` : 'not created yet'}\n` +
    `Launch fee: <b>${LAUNCH_FEE_PERCENT}%</b> of the XRP you add to the pool.\n\n` +
    '<b>Community</b>\n' +
    'X: https://x.com/emberlaunchbot\n' +
    'Telegram: https://t.me/emberlaunchpad\n' +
    'Bot: https://t.me/Emberlaunchbot';;
  await sendMessage(chatId, text, mainMenu(userId, network));
}

async function sendHelp(chatId, userId, network) {
  const text =
    '<b>Ember bot — help</b>\n\n' +
    '/start — main menu\n' +
    '/wallet — create or view your wallet, and show your keys\n' +
    '/import — import a wallet from a seed phrase or key\n' +
    '/lock — remove your wallet key from bot memory\n' +
    '/fund — fund your wallet from an external link\n' +
    '/launch — launch a token step by step\n' +
    '/mytokens — view and edit your tokens\n' +
    '/trade — paste a token address, check your position, buy or sell\n' +
    '/earnings — XRP you earned as a developer from trades\n' +
    '/escrow — view, create and claim token escrows\n' +
    '/presales — view presales, stats and contribute XRP\n' +
    '/fees — fee rule and fees earned\n' +
    '/sniper — your sniper wallet, buy amount and keys\n' +
    '/network — switch Mainnet, Testnet or Devnet\n' +
    '/cancel — stop the current step\n\n' +
    `<b>Launch fee:</b> ${LAUNCH_FEE_PERCENT}% of the XRP added to the AMM pool. ` +
    'It is paid on top of the pool liquidity. Example: 10 XRP pool → 1 XRP fee.\n\n' +
    '<b>Dev tokens:</b> at launch, choose Claim, Escrow, or Claim later. Claim sends the dev tokens to your wallet at launch. ' +
    'Escrow locks the dev tokens until a release time; the tokens then go to your wallet. ' +
    'Claim later locks the dev tokens on-chain with a secret key. They do not show in holder lists until you claim them. Open My tokens to claim them to your wallet at any time.\n\n' +
    '<b>Presale (resale) launch:</b> send /launch and choose Presale. You pay a 2 XRP service fee to make the presale live. ' +
    'Contributors send XRP from the bot with /presales. The XRP sits in a presale escrow nobody controls. ' +
    'If the soft cap is not met, every contribution goes back to its wallet. ' +
    'If the soft cap is met, the token goes live 1 hour after the presale ends: the raised XRP opens the AMM pool, ' +
    'investors get their tokens, and the dev tokens stay locked for 2 weeks or 1 month. ' +
    'Dev allocation can be up to 50%; the rest is split evenly between investors and the pool. ' +
    'The bot posts alerts in the Ember group when a presale goes live and when it is 25%, 50% and 100% filled.\n\n' +
    '<b>Trading:</b> paste a token issuer address to see your position. Buy or sell against the token XRP pool. ' +
    'The bot sets the buy and sell slippage for each token.\n\n' +
    `<b>Developer earnings:</b> the developer earns <b>${DEV_TRADE_FEE_PERCENT}%</b> of every trade on their token made in this bot. ` +
    'The fee is paid to the dev wallet with each trade and is shown in /earnings.\n\n' +
    `<b>Trading fee:</b> at launch you choose the AMM trading fee, from 0% to ${MAX_TRADING_FEE_PERCENT}%. ` +
    'The pool takes this fee on each swap.\n\n' +
    '<b>Wallet keys:</b> the bot does not save your key on the server. It shows your 12-word phrase and private key once, when it creates the wallet. ' +
    'Save them yourself. The bot keeps the key in memory only while you use it, and removes it on /lock or after 30 minutes without use. ' +
    'After a restart it asks for the key again before launch or trade.\n\n' +
    '<b>Escrow:</b> open Escrows to lock any token from your bot wallet until an end date, then claim it back. You can also escrow dev tokens at launch.\n\n' +
    '<b>Password:</b> open My wallet and tap Set password. Then use the password for launch, trade and escrow instead of your 12-word phrase. Send /lock to lock the key in memory.\n\n' +
    '<b>Locks:</b> the issuer and LP accounts are blackholed at launch. The pool can never be withdrawn.\n\n' +
    '<b>Community</b>\n' +
    'X: https://x.com/emberlaunchbot\n' +
    'Telegram: https://t.me/emberlaunchpad\n' +
    'Bot: https://t.me/Emberlaunchbot';
  await sendMessage(chatId, text, [
    [btn('Create / view wallet', 'menu:wallet'), btn('Launch token', 'menu:launch')],
    [btn('Main menu', 'menu:home')],
  ]);
}

async function sendNetworkMenu(chatId, userId, network) {
  const rows = NETWORKS.map((item) => [
    btn(`${item.label}${item.key === network ? ' ✓' : ''} — ${item.isTest ? 'test XRP' : 'real XRP'}`, `net:${item.key}`),
  ]);
  rows.push([btn('Main menu', 'menu:home')]);
  await sendMessage(
    chatId,
    `<b>Choose a network</b>\n\nCurrent: <b>${NETWORK_MAP[network].label}</b>\nEach network has its own bot wallet. Switching networks cancels the current step.`,
    rows,
  );
}

/* ---------- Wallet screen ---------- */

function keysBlock(backup) {
  return (
    '\n\n<b>Save these in a safe place</b>\n' +
    `Address:\n<code>${esc(backup.address)}</code>\n` +
    (backup.phrase ? `12-word phrase:\n<code>${esc(backup.phrase)}</code>\n` : '') +
    `Private key:\n<code>${esc(backup.privateKey)}</code>\n\n` +
    'Anyone with the phrase or private key controls this wallet. Do not share them. Keep a copy offline. ' +
    'Delete this message after you save the keys.'
  );
}

async function sendWallet(chatId, userId, network, { created = false } = {}) {
  const existed = Boolean(getBotWallet(userId, network));
  const row = ensureWallet(userId, network);
  let state;
  try {
    state = await getAccountState(network, row.address);
  } catch {
    state = null;
  }
  const netInfo = NETWORK_MAP[network];
  let balanceLine = 'Could not read the balance right now.';
  if (state) {
    balanceLine = state.exists
      ? `<b>${fmtDrops(state.balanceDrops)} XRP</b>`
      : 'Not funded yet. Use the Fund wallet button.';
  }
  const isNew = created || !existed;
  let backup = null;
  try {
    backup = walletBackup(row);
  } catch {
    backup = null;
  }
  let text =
    `<b>${isNew ? 'Wallet created' : 'Your wallet'}</b>\n\n` +
    `Network: <b>${netInfo.label}</b>\n` +
    `Address:\n<code>${row.address}</code>\n\n` +
    `Balance: ${balanceLine}\n\n` +
    (hasPassword(row)
      ? 'Your key is locked with your password. Enter the password to use the wallet after it is locked. ' +
        'The bot does not store your password.\n\n'
      : 'The bot does not store your key on the server. Set a password to use it for launch, trade and escrow.\n\n') +
    'Fund it from any external XRP wallet with the button below.';
  if (isNew && backup) {
    text += keysBlock(backup);
    text += '\n\nThe bot keeps this key in memory only. Send /lock to remove it from memory.';
  } else if (hasStoredKey(row)) {
    text +=
      '\n\nThis wallet has an old encrypted key copy on the server. ' +
      'Show your keys, save them, then remove the copy from the server.';
  } else if (!backup) {
    text +=
      '\n\nThe bot does not have your key in memory now. ' +
      (hasPassword(row)
        ? 'It will ask for your password before launch, trade or escrow.'
        : 'It will ask for your 12-word phrase or private key before launch, trade or escrow.');
  } else {
    text += '\n\nYour key is in memory only. Send /lock to remove it.';
  }
  const keyboard = [];
  keyboard.push([btn('Show keys', 'wallet:keys'), btn('Lock keys', 'wallet:lock')]);
  keyboard.push([btn(hasPassword(row) ? 'Change password' : 'Set password', 'wallet:password')]);
  if (hasStoredKey(row)) keyboard.push([btn('Remove key from server', 'wallet:removekey')]);
  keyboard.push([btn('Fund wallet', 'menu:fund'), btn('Refresh balance', 'wallet:refresh')]);
  keyboard.push([btn('Import wallet', 'wallet:import'), btn('Launch token', 'menu:launch')]);
  keyboard.push([btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, text, keyboard);
}

async function sendWalletKeys(chatId, userId, network) {
  const row = getBotWallet(userId, network);
  if (!row) {
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  let backup = null;
  try {
    backup = walletBackup(row);
  } catch {
    backup = null;
  }
  if (!backup) {
    await promptUnlock(chatId, userId, network, { then: 'keys' });
    return;
  }
  const text =
    '<b>Main wallet keys</b>\n\n' +
    `Network: <b>${NETWORK_MAP[network].label}</b>\n` +
    `Address:\n<code>${esc(backup.address)}</code>\n` +
    (backup.phrase ? `12-word phrase:\n<code>${esc(backup.phrase)}</code>\n` : '') +
    `Private key:\n<code>${esc(backup.privateKey)}</code>\n\n` +
    'Anyone with the phrase or private key controls this wallet and its tokens. ' +
    'Do not share them. Keep a copy offline. Delete this message after you save the keys.' +
    (backup.storedOnServer
      ? '\n\nThis wallet has an old encrypted key copy on the server. Use the Remove key from server button to delete it.'
      : '\n\nThis key is in memory only. It is not saved on the server. Send /lock to remove it.');
  const keyboard = [
    [btn('Lock keys', 'wallet:lock'), btn('My wallet', 'menu:wallet')],
  ];
  if (backup.storedOnServer) keyboard.unshift([btn('Remove key from server', 'wallet:removekey')]);
  keyboard.push([btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, text, keyboard);
}

async function promptUnlock(chatId, userId, network, pending) {
  const row = getBotWallet(userId, network);
  saveSession(userId, { state: 'unlock', network, unlock: pending });
  const usesPassword = hasPassword(row);
  await sendMessage(
    chatId,
    '<b>Unlock your wallet</b>\n\n' +
      `Wallet: <code>${row?.address ?? '—'}</code>\n\n` +
      (usesPassword
        ? 'Send your wallet password.\n' +
          'The bot does not store your password. It only uses it to unlock the key for this action.\n'
        : 'Send your 12-word phrase or private key.\n' +
          'The bot keeps the key in memory only. It does not save it on disk or in the database.\n') +
      'The key stays in memory for 30 minutes after the last use. Send /lock to remove it.\n\n' +
      (usesPassword
        ? 'If you forgot your password, send your 12-word phrase or private key instead. Send /cancel to stop.'
        : 'After you send it, delete the message with your key from this chat.'),
    [[btn('Cancel', 'flow:cancel')]],
  );
}

async function handleUnlockText(chatId, userId, network, session, text, msg) {
  const pending = session.unlock ?? {};
  const row = getBotWallet(userId, network);
  if (!row) {
    resetSession(userId, network);
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  let secret = null;
  if (hasPassword(row)) {
    try {
      const unlocked = decryptWithPassword(row.protected_seed, text);
      const unlockedWallet = walletFromSecretValue(unlocked);
      if (unlockedWallet.classicAddress === row.address) secret = unlocked;
    } catch {
      /* try the phrase or private key next */
    }
  }
  if (!secret) {
    let imported;
    try {
      imported = await walletFromSecretInput(text);
    } catch (error) {
      await sendMessage(
        chatId,
        hasPassword(row)
          ? 'Wrong password. Send your password, or send your 12-word phrase or private key, or send /cancel.'
          : `${esc(error.message || 'That key is not valid.')} Send your 12-word phrase or private key, or send /cancel.`,
        [[btn('Cancel', 'flow:cancel')]],
      );
      return;
    }
    if (imported.wallet.classicAddress !== row.address) {
      await sendMessage(
        chatId,
        `That ${hasPassword(row) ? 'password or key' : 'key'} does not match your wallet <code>${esc(row.address)}</code>. ` +
          'Try again, or send /cancel.',
        [[btn('Cancel', 'flow:cancel')]],
      );
      return;
    }
    secret = imported.secret;
  }
  rememberKey(userId, network, secret);
  if (msg?.message_id) {
    void tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
  }
  resetSession(userId, network);
  await sendMessage(chatId, 'Wallet unlocked. The key is in memory only. Send /lock to remove it.');
  if (pending.then === 'presaleConfirm' && pending.launch) {
    saveSession(userId, { state: 'launch', network, launch: pending.launch });
    await handlePresaleConfirm(chatId, userId, network, null, null);
    return;
  }
  if (pending.then === 'presaleContribute' && pending.presaleId) {
    await startPresaleContribute(chatId, userId, network, pending.presaleId);
    return;
  }
  if (pending.then === 'presaleContributeAmount' && pending.presaleId) {
    saveSession(userId, { state: 'presaleContribute', network, contribute: { presaleId: pending.presaleId } });
    await executePresaleContribution(chatId, userId, network, pending.presaleId, dropsToXrpString(pending.amount));
    return;
  }
  if (pending.then === 'launch' && pending.launch) {
    if (pending.resume?.issuerSeed) {
      saveSession(userId, { state: 'launch', network, launch: pending.launch });
      await handleConfirmLaunch(chatId, userId, null, null, pending.resume);
      return;
    }
    saveSession(userId, { state: 'launch', network, launch: pending.launch });
    await sendConfirm(chatId, userId, network, pending.launch);
    return;
  }
  if (pending.then === 'keys') {
    await sendWalletKeys(chatId, userId, network);
    return;
  }
  if (pending.then === 'buy') {
    const token = await resolveToken(pending.tokenId);
    if (token) {
      await executeBuy(chatId, userId, network, token, pending.amount);
      return;
    }
  }
  if (pending.then === 'sell') {
    const token = await resolveToken(pending.tokenId);
    if (token) {
      await executeSell(chatId, userId, network, token, pending.amount);
      return;
    }
  }
  if (pending.then === 'escrow') {
    await releaseEscrowById(chatId, userId, pending.escrowId);
    return;
  }
  if (pending.then === 'devclaim') {
    await claimDevAllocation(chatId, userId, pending.claimId);
    return;
  }
  if (pending.then === 'newescrow' && pending.escrow) {
    saveSession(userId, { state: 'escrow', network, escrow: pending.escrow });
    await executeNewEscrow(chatId, userId, network);
    return;
  }
  if (pending.then === 'setpassword') {
    await promptNewPassword(chatId, userId, network);
    return;
  }
  await sendMainMenu(chatId, userId, network);
}

/* ---------- Wallet password ---------- */

// Temporary new passwords stay in RAM only until the user confirms them.
const passwordAttempts = new Map();

function passwordSlot(userId, network) {
  return `${userId}:${network}`;
}

async function startPasswordSetup(chatId, userId, network) {
  const row = getBotWallet(userId, network);
  if (!row) {
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  if (hasPassword(row)) {
    saveSession(userId, { state: 'password', network, password: { stage: 'current' } });
    await sendMessage(
      chatId,
      '<b>Change wallet password</b>\n\n' +
        'Send your current password first.\n' +
        'If you forgot it, send /cancel and import your 12-word phrase or private key again.',
      [[btn('Cancel', 'wallet:cancel')]],
    );
    return;
  }
  if (!walletFromRow(row)) {
    await promptUnlock(chatId, userId, network, { then: 'setpassword' });
    return;
  }
  await promptNewPassword(chatId, userId, network);
}

async function promptNewPassword(chatId, userId, network) {
  passwordAttempts.delete(passwordSlot(userId, network));
  saveSession(userId, { state: 'password', network, password: { stage: 'new' } });
  await sendMessage(
    chatId,
    '<b>Set wallet password</b>\n\n' +
      'Send a password with 8 to 64 characters.\n' +
      'Use it for launch, trade, escrow and other wallet actions.\n\n' +
      'The bot does not store your password. It stores your wallet key locked with your password.\n' +
      'Keep your 12-word phrase safe too. If you forget the password, import the phrase again.',
    [[btn('Cancel', 'wallet:cancel')]],
  );
}

async function handlePasswordText(chatId, userId, network, session, text, msg) {
  const stage = session.password?.stage ?? 'new';
  const row = getBotWallet(userId, network);
  if (!row) {
    resetSession(userId, network);
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  if (msg?.message_id) {
    void tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
  }
  if (stage === 'current') {
    let secret = null;
    try {
      const unlocked = decryptWithPassword(row.protected_seed, text);
      const wallet = walletFromSecretValue(unlocked);
      if (wallet.classicAddress === row.address) secret = unlocked;
    } catch {
      /* wrong password */
    }
    if (!secret) {
      await sendMessage(chatId, 'That password is not correct. Send your current password, or send /cancel.', [
        [btn('Cancel', 'wallet:cancel')],
      ]);
      return;
    }
    rememberKey(userId, network, secret);
    await promptNewPassword(chatId, userId, network);
    return;
  }
  if (stage === 'new') {
    if (text.length < 8 || text.length > 64) {
      await sendMessage(chatId, 'Password must be 8 to 64 characters. Send another password, or send /cancel.', [
        [btn('Cancel', 'wallet:cancel')],
      ]);
      return;
    }
    passwordAttempts.set(passwordSlot(userId, network), { password: text, at: Date.now() });
    session.password.stage = 'confirm';
    saveSession(userId, session);
    await sendMessage(chatId, 'Send the same password again to confirm.', [
      [btn('Cancel', 'wallet:cancel')],
    ]);
    return;
  }
  const pending = passwordAttempts.get(passwordSlot(userId, network));
  if (!pending || Date.now() - pending.at > 15 * 60 * 1000) {
    await promptNewPassword(chatId, userId, network);
    return;
  }
  if (pending.password !== text) {
    passwordAttempts.delete(passwordSlot(userId, network));
    await sendMessage(chatId, 'The passwords do not match. Send a new password, or send /cancel.', [
      [btn('Cancel', 'wallet:cancel')],
    ]);
    await promptNewPassword(chatId, userId, network);
    return;
  }
  const secret = secretForRow(row);
  if (!secret) {
    passwordAttempts.delete(passwordSlot(userId, network));
    resetSession(userId, network);
    await sendMessage(chatId, 'The wallet key is not in memory now. Open My wallet and set the password again.', [
      [btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  try {
    saveBotWalletPassword(userId, network, encryptWithPassword(secret, pending.password));
  } catch (error) {
    console.error('[bot] password save failed:', error?.message ?? error);
    passwordAttempts.delete(passwordSlot(userId, network));
    await sendMessage(chatId, 'Could not save the password lock. Try again.', [btn('Try again', 'wallet:password')]);
    return;
  }
  passwordAttempts.delete(passwordSlot(userId, network));
  rememberKey(userId, network, secret);
  resetSession(userId, network);
  await sendMessage(
    chatId,
    '<b>Password set</b>\n\n' +
      'Use this password for launch, trade, escrow and wallet actions.\n' +
      'The bot does not store your password. Send /lock to lock the key in memory.\n' +
      'Keep your 12-word phrase safe. If you forget the password, import the phrase again.',
    [[btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')]],
  );
}

async function startWalletImport(chatId, userId, network, { force = false } = {}) {
  const existing = getBotWallet(userId, network);
  const tokenCount = existing ? listTokensByOwner(existing.address, network).length : 0;
  if (existing && tokenCount > 0 && !force) {
    await sendMessage(
      chatId,
      `<b>Import a wallet?</b>\n\n` +
        `Your current wallet <code>${existing.address}</code> owns <b>${tokenCount}</b> token${tokenCount === 1 ? '' : 's'} on ${NETWORK_MAP[network].label}.\n\n` +
        'If you import another wallet, this bot will replace the current wallet. You will not be able to edit those tokens unless you import the current wallet again.\n\n' +
        'Continue only if you have the current wallet key or seed phrase saved.',
      [[btn('Continue import', 'wallet:import:confirm')], [btn('Cancel', 'wallet:cancel')]],
    );
    return;
  }
  const next = { state: 'import', network };
  saveSession(userId, next);
  await sendMessage(
    chatId,
    '<b>Import a wallet</b>\n\n' +
      'Send your seed phrase (12 to 24 words) or private key.\n\n' +
      'The bot keeps the key in memory only. It does not save the key on disk or in the database.\n' +
      (existing ? 'This replaces your current wallet on this network. ' : '') +
      'Keep it private. Delete your message after you send it.',
    [[btn('Cancel', 'flow:cancel')]],
  );
}

/* ---------- Funding ---------- */

function xrpTextToDrops(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

async function createFundingRequest(userId, network, address, amountXrp) {
  expirePendingFundRequestsForUser(userId);
  let baseline = 0n;
  try {
    baseline = await getAccountBalanceDrops(network, address);
  } catch {
    baseline = 0n;
  }
  const now = Date.now();
  const request = insertFundRequest({
    id: crypto.randomUUID(),
    network,
    address,
    telegramUserId: userId,
    amountXrp,
    baselineDrops: baseline.toString(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + FUND_TTL_MS).toISOString(),
  });
  return request;
}

async function sendFundingPrompt(chatId, userId, network, amountXrp, { intro = '', extraRows = [] } = {}) {
  const row = getBotWallet(userId, network);
  if (!row) {
    await sendWallet(chatId, userId, network, { created: true });
    return null;
  }
  const request = await createFundingRequest(userId, network, row.address, amountXrp);
  const netInfo = NETWORK_MAP[network];
  const text =
    `<b>Fund your wallet</b>\n\n` +
    `${intro ? `${intro}\n\n` : ''}` +
    `Network: <b>${netInfo.label}</b>\n` +
    `Amount: <b>${fmtXrp(amountXrp)} XRP</b>\n` +
    `Send to:\n<code>${row.address}</code>\n\n` +
    'Send the XRP to the address above from any XRP wallet. The bot checks the balance and messages you when it arrives.' +
    `\n\nThis request is valid for 2 hours.`;
  const keyboard = [];
  keyboard.push([btn('I sent XRP — check now', `fund:check:${request.id}`)]);
  keyboard.push(...extraRows);
  keyboard.push([btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, text, keyboard);
  return request;
}

async function sendFundMenu(chatId, userId, network) {
  if (!getBotWallet(userId, network)) {
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  let amount = '16';
  try {
    const reserves = await getLaunchReserves(network);
    const costs = estimateServerLaunch({
      liquidityDrops: 10_000_000n,
      devPercent: 0,
      baseDrops: reserves.baseDrops,
      incDrops: reserves.incDrops,
    });
    amount = dropsToXrpString(costs.walletMinimum);
  } catch {
    /* use fallback amount */
  }
  await sendFundingPrompt(
    chatId,
    userId,
    network,
    amount,
    {
      intro: `Suggested amount: enough for a 10 XRP launch, the 1 XRP launch fee and network reserves.`,
      extraRows: [[btn('Choose another amount', 'fund:custom')]],
    },
  );
}

async function handleFundCheck(chatId, userId, callbackId, requestId) {
  const request = getFundRequest(requestId);
  if (!request || String(request.telegram_user_id) !== String(userId)) {
    await answerCallback(callbackId, 'Funding request not found.', true);
    return;
  }
  let balance;
  try {
    balance = await getAccountBalanceDrops(request.network, request.address);
  } catch {
    await answerCallback(callbackId, 'Could not read the balance right now. Try again.', true);
    return;
  }
  const baseline = BigInt(request.baseline_drops ?? '0');
  const received = balance > baseline ? balance - baseline : 0n;
  const required = xrpTextToDrops(request.amount_xrp) ?? 1_000_000n;
  if (request.status === 'pending' && received >= required) {
    markFundRequestFunded(request.id, new Date().toISOString(), received.toString());
    await answerCallback(callbackId, 'Payment received.');
    await notifyFunded(request, received);
    return;
  }
  if (request.status === 'funded') {
    await answerCallback(callbackId, 'This request is already funded.');
    return;
  }
  if (request.status === 'expired') {
    await answerCallback(callbackId, 'This funding request expired. Start again.', true);
    return;
  }
  await answerCallback(
    callbackId,
    `Not yet. Received ${fmtDrops(received)} of ${fmtDrops(required)} XRP.`,
    true,
  );
}

async function notifyFunded(request, receivedDrops) {
  const userId = request.telegram_user_id;
  const chatId = Number(userId);
  const session = loadSession(userId);
  const network = request.network;
  let balanceText = '';
  try {
    const state = await getAccountState(network, request.address);
    balanceText = ` Balance: <b>${fmtDrops(state.balanceDrops)} XRP</b>.`;
  } catch {
    /* ignore */
  }
  const text =
    `<b>Payment received</b>\n\n` +
    `Received <b>${fmtDrops(receivedDrops)} XRP</b> on ${NETWORK_MAP[network].label}.${balanceText}`;
  if (session.state === 'launch' && session.launch?.stage === 'confirm' && session.network === network) {
    await sendMessage(chatId, `${text}\n\nYour launch is ready to confirm.`);
    await sendConfirm(chatId, userId, network, session.launch);
    return;
  }
  await sendMessage(chatId, text, [
    [btn('Launch token', 'menu:launch'), btn('My wallet', 'menu:wallet')],
    [btn('Main menu', 'menu:home')],
  ]);
}

async function checkPendingFunding() {
  if (watching) return;
  watching = true;
  try {
    const now = new Date();
    expireFundRequests(now.toISOString());
    const pending = listPendingFundRequests(now.toISOString());
    for (const request of pending) {
      try {
        const balance = await getAccountBalanceDrops(request.network, request.address);
        const baseline = BigInt(request.baseline_drops ?? '0');
        const received = balance > baseline ? balance - baseline : 0n;
        const required = xrpTextToDrops(request.amount_xrp) ?? 1_000_000n;
        if (received >= required) {
          markFundRequestFunded(request.id, new Date().toISOString(), received.toString());
          markFundRequestNotified(request.id, new Date().toISOString());
          await notifyFunded(request, received);
        }
      } catch (error) {
        console.error('[bot] funding check failed:', error.message);
      }
    }
  } catch (error) {
    console.error('[bot] funding watcher error:', error.message);
  } finally {
    watching = false;
  }
}

/* ---------- Launch flow ---------- */

const STEP_LABELS = {
  fundIssuer: 'Create issuer account',
  fundPool: 'Create liquidity account',
  feePayment: `Pay ${LAUNCH_FEE_PERCENT}% launch fee`,
  issuerRipple: 'Enable DefaultRipple',
  issuerDomain: 'Set issuer domain',
  poolTrust: 'Open pool trust line',
  devTrust: 'Open your dev trust line',
  issuePool: 'Issue pool supply',
  issueDev: 'Send dev tokens to your wallet',
  issuerLock: 'Allow token locks (issuer)',
  devEscrow: 'Lock dev tokens in escrow',
  snipeTrust: 'Open sniper trust line',
  ammCreate: 'Create XRP / token AMM pool',
  snipe: 'Sniper first buy',
  lockIssuerKey: 'Blackhole issuer regular key',
  lockIssuerMaster: 'Disable issuer master key',
  lockPoolKey: 'Blackhole LP regular key',
  lockPoolMaster: 'Disable LP master key',
};

/** Dev mode for a launch: escrow, later (claim from My tokens), or claim at launch. */
function devModeOf(launch) {
  if (launch?.escrowFinishAfter) return 'escrow';
  if (launch?.devMode === 'later') return 'later';
  return 'claim';
}

function stepLabel(id, devMode = 'claim') {
  if (devMode === 'escrow' && id === 'issueDev') return 'Send dev tokens to escrow';
  if (devMode === 'later' && id === 'issueDev') return 'Send dev tokens to your wallet';
  if (devMode === 'later' && id === 'devEscrow') return 'Lock dev tokens until claim';
  return STEP_LABELS[id];
}

function launchStepIds(network, devPercent, devMode = 'claim') {
  const escrow = devMode === 'escrow';
  const later = devMode === 'later' && devPercent > 0;
  const lock = escrow || later;
  const ids = ['fundIssuer', 'fundPool', 'feePayment', 'issuerRipple', 'issuerLock'];
  if (LAUNCH_DOMAIN) ids.push('issuerDomain');
  ids.push('poolTrust');
  if (devPercent > 0) ids.push('devTrust');
  ids.push('issuePool');
  if (devPercent > 0) ids.push('issueDev');
  if (lock) ids.push('devEscrow');
  if (isSniperEnabled(network)) ids.push('snipeTrust', 'ammCreate', 'snipe');
  else ids.push('ammCreate');
  ids.push('lockIssuerKey', 'lockIssuerMaster', 'lockPoolKey', 'lockPoolMaster');
  return ids;
}

function parseSupplyInput(raw) {
  const clean = String(raw ?? '').replace(/[,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)([kmbt])?$/i.exec(clean);
  if (!match) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[(match[2] ?? '').toLowerCase()] ?? 1;
  const value = Number(match[1]) * mult;
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000_000_000_000) return null;
  return String(value);
}

function isSkip(text) {
  return /^(-|skip|none|no)$/i.test(String(text ?? '').trim());
}

async function startLaunch(chatId, userId, network) {
  forgetLaunchResume(userId, network);
  if (!getBotWallet(userId, network)) {
    await sendWallet(chatId, userId, network, { created: true });
    await sendMessage(chatId, 'Save your wallet keys first. Fund the wallet, then send /launch again.', [
      [btn('Fund wallet', 'menu:fund')],
    ]);
    return;
  }
  const session = { state: 'launch', network, launch: { stage: 'mode' } };
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `<b>New launch on ${NETWORK_MAP[network].label}</b>\n\n` +
      'Choose how you want to launch:\n\n' +
      '<b>Instant launch:</b> you add the XRP liquidity. The token and pool go live at once.\n' +
      `<b>Presale (resale):</b> raise XRP from contributors into escrow nobody controls. The token goes live 1 hour after the presale ends. Service fee: <b>${fmtDrops(PRESALE_FEE_DROPS)} XRP</b>.`,
    [
      [btn('Instant launch', 'launch:mode:instant'), btn('Presale (resale)', 'launch:mode:presale')],
      cancelRow(),
    ],
  );
}

async function startInstantLaunch(chatId, userId, network) {
  const session = { state: 'launch', network, launch: { stage: 'name' } };
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `<b>Instant launch on ${NETWORK_MAP[network].label}</b>\n\n` +
      'Step 1 of 12: Send the token <b>name</b> (1–40 characters).',
    [cancelRow()],
  );
}

async function startPresaleLaunch(chatId, userId, network) {
  const session = { state: 'launch', network, launch: { kind: 'presale', stage: 'name' } };
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `<b>New presale launch on ${NETWORK_MAP[network].label}</b>\n\n` +
      'Presale step 1: Send the token <b>name</b> (1–40 characters).',
    [cancelRow()],
  );
}

async function promptTicker(chatId, userId, session) {
  session.launch.stage = 'ticker';
  saveSession(userId, session);
  await sendMessage(chatId, 'Step 2 of 12: Send the <b>ticker</b> (3–20 letters or numbers). Example: SPARK', [cancelRow()]);
}

async function promptDescription(chatId, userId, session) {
  session.launch.stage = 'description';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    'Step 3 of 12: Send a short <b>description</b> (up to 280 characters), or tap Skip.',
    [[btn('Skip', 'flow:skip:description')], cancelRow()],
  );
}

async function promptSupply(chatId, userId, session) {
  session.launch.stage = 'supply';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `${session.launch.kind === 'presale' ? 'Presale step 4' : 'Step 4 of 12'}: Send the <b>total supply</b> as a whole number, or pick one below.`,
    [
      [btn('100M', 'flow:supply:100000000'), btn('1B', 'flow:supply:1000000000')],
      [btn('10B', 'flow:supply:10000000000'), btn('100B', 'flow:supply:100000000000')],
      cancelRow(),
    ],
  );
}

async function promptLiquidity(chatId, userId, session) {
  session.launch.stage = 'liquidity';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `Step 5 of 12: Send the <b>pool liquidity</b> in XRP (minimum 10 XRP).\n\n` +
      `The launch fee is <b>${LAUNCH_FEE_PERCENT}%</b> of this amount, paid on top. Example: 10 XRP pool → 1 XRP fee.`,
    [
      [btn('10 XRP', 'flow:liq:10'), btn('50 XRP', 'flow:liq:50')],
      [btn('100 XRP', 'flow:liq:100'), btn('500 XRP', 'flow:liq:500')],
      cancelRow(),
    ],
  );
}

async function promptTradingFee(chatId, userId, session) {
  session.launch.stage = 'tradingFee';
  session.launch.tradingFeePercent = 0.3;
  session.launch.tradingFee = 300;
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `Step 6 of 12: Choose the <b>AMM trading fee</b> (0–${MAX_TRADING_FEE_PERCENT}%).\n\n` +
      'The pool takes this fee on each swap. It is separate from the Ember launch fee and the dev trade fee.\n' +
      'Send a percent from 0 to 1 (up to 3 decimals), or tap a button.',
    [
      [btn('0.1%', 'flow:fee:0.1'), btn('0.3%', 'flow:fee:0.3')],
      [btn('0.5%', 'flow:fee:0.5'), btn('1% (max)', 'flow:fee:1')],
      cancelRow(),
    ],
  );
}

async function applyTradingFeePercent(chatId, userId, session, raw) {
  const parsed = parseTradingFeePercent(raw);
  if (!parsed) {
    await sendMessage(
      chatId,
      `Send a trading fee from 0% to ${MAX_TRADING_FEE_PERCENT}%, with up to 3 decimals. Example: 0.3`,
      [
        [btn('0.1%', 'flow:fee:0.1'), btn('0.3%', 'flow:fee:0.3')],
        [btn('0.5%', 'flow:fee:0.5'), btn('1% (max)', 'flow:fee:1')],
        cancelRow(),
      ],
    );
    return;
  }
  session.launch.tradingFeePercent = parsed.percent;
  session.launch.tradingFee = parsed.units;
  await promptDev(chatId, userId, session);
}

async function promptDev(chatId, userId, session) {
  const launch = session.launch;
  if (launch.kind === 'presale') {
    launch.stage = 'dev';
    saveSession(userId, session);
    await sendMessage(
      chatId,
      `Presale step 5: Choose your <b>dev allocation</b> (0–${PRESALE_MAX_DEV_PERCENT}%).\n\n` +
        `Supply: <b>${fmtToken(launch.supply)}</b>\n\n` +
        'The rest of the supply is split evenly: half to presale investors and half to the AMM pool.\n' +
        'Example: 20% dev → 40% to investors and 40% to the pool.\n\n' +
        'Dev tokens are locked in a timed escrow for 2 weeks or 1 month after the token goes live.\n\n' +
        `Send a whole number from 0 to ${PRESALE_MAX_DEV_PERCENT}, or tap a button.`,
      [
        [btn('0%', 'flow:dev:0'), btn('10%', 'flow:dev:10'), btn('20%', 'flow:dev:20')],
        [btn('30%', 'flow:dev:30'), btn('40%', 'flow:dev:40'), btn('50%', 'flow:dev:50')],
        cancelRow(),
      ],
    );
    return;
  }
  const liquidity = parseLiquidity(launch.liquidityXrp);
  const maxDev = tierMaxDevPercent(liquidity.xrp);
  const feeDrops = launchFeeDrops(liquidity.drops);
  launch.stage = 'dev';
  saveSession(userId, session);
  const presets = Array.from(new Set(maxDev > 0 ? [0, Math.round(maxDev / 2), maxDev] : [0]));
  const row = presets.map((value) =>
    btn(value === 0 ? '0%' : value === maxDev ? `Max ${value}%` : `${value}%`, `flow:dev:${value}`),
  );
  await sendMessage(
    chatId,
    `Step 7 of 12: Choose your <b>dev claim</b> (0–${maxDev}%). The pool gets the rest of the supply.\n\n` +
      `Pool liquidity: <b>${fmtXrp(launch.liquidityXrp)} XRP</b>\n` +
      `AMM trading fee: <b>${fmtPercent(launch.tradingFeePercent)}</b>\n` +
      `Launch fee (${LAUNCH_FEE_PERCENT}% of LP): <b>${fmtDrops(feeDrops)} XRP</b>\n\n` +
      'Send a whole number from 0 to the cap, or tap a button.',
    [row, cancelRow()],
  );
}

async function promptEscrow(chatId, userId, session) {
  const launch = session.launch;
  launch.stage = 'escrow';
  saveSession(userId, session);
  const { dev } = splitSupply(launch.supply, launch.devPercent);
  await sendMessage(
    chatId,
    `Step 8 of 12: What will you do with your <b>dev tokens</b>?\n\n` +
      `Dev tokens: <b>${fmtToken(dev.toString())} ${esc(launch.ticker)}</b>\n\n` +
      '<b>Claim to wallet:</b> the tokens go to your wallet at launch.\n' +
      '<b>Escrow:</b> the tokens go to escrow at launch. They stay locked there and go to your wallet at the release time.\n' +
      '<b>Claim later:</b> the tokens stay locked on-chain and hidden from holder lists. Open My tokens to claim them to your wallet at any time.',
    [
      [btn('Claim to wallet', 'flow:escrow:claim'), btn('Escrow', 'flow:escrow:escrow')],
      [btn('Claim later', 'flow:escrow:later')],
      cancelRow(),
    ],
  );
}

async function promptEscrowTime(chatId, userId, session) {
  session.launch.stage = 'escrow';
  session.launch.devMode = 'escrow';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    'Choose the escrow <b>release time</b>. At that time, the dev tokens go from escrow to your wallet.',
    [
      [btn('1 day', 'flow:escrow:1'), btn('7 days', 'flow:escrow:7')],
      [btn('30 days', 'flow:escrow:30'), btn('Custom time', 'flow:escrow:custom')],
      [btn('Back', 'flow:escrow:back')],
      cancelRow(),
    ],
  );
}

async function applyEscrowChoice(chatId, userId, session, value) {
  const launch = session.launch;
  if (value === 'claim' || value === 'none') {
    launch.devMode = 'claim';
    launch.escrowFinishAfter = null;
    await promptLogo(chatId, userId, session);
    return;
  }
  if (value === 'later') {
    launch.devMode = 'later';
    launch.escrowFinishAfter = null;
    await promptLogo(chatId, userId, session);
    return;
  }
  if (value === 'escrow') {
    await promptEscrowTime(chatId, userId, session);
    return;
  }
  if (value === 'back') {
    await promptEscrow(chatId, userId, session);
    return;
  }
  if (value === 'custom') {
    launch.stage = 'escrowTime';
    saveSession(userId, session);
    const example = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    await sendMessage(
      chatId,
      'Send the escrow <b>release time</b> in UTC. Use <code>YYYY-MM-DD HH:MM</code> or <code>YYYY-MM-DD HH:MM:SS</code>.\n' +
        `Example: <code>${example}</code>`,
      [cancelRow()],
    );
    return;
  }
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    await sendMessage(chatId, 'Choose an escrow time with the buttons, or send /cancel.', [cancelRow()]);
    return;
  }
  launch.devMode = 'escrow';
  launch.escrowFinishAfter = new Date(Date.now() + days * 86400 * 1000).toISOString();
  await promptLogo(chatId, userId, session);
}

async function promptLogo(chatId, userId, session) {
  session.launch.stage = 'logo';
  saveSession(userId, session);
  const label = session.launch.kind === 'presale' ? 'Presale step 10' : 'Step 9 of 12';
  await sendMessage(
    chatId,
    `${label}: Send a <b>logo image</b> (PNG, JPG, WEBP or GIF, up to 10 MB), or tap Skip.\n\nNo logo? Ember makes a simple colored mark from your ticker.`,
    [[btn('Skip', 'flow:skip:logo')], cancelRow()],
  );
}

async function promptWebsite(chatId, userId, session) {
  session.launch.stage = 'website';
  saveSession(userId, session);
  const label = session.launch.kind === 'presale' ? 'Presale step 11' : 'Step 10 of 12';
  await sendMessage(chatId, `${label}: Send your <b>website link</b>, or tap Skip.`, [
    [btn('Skip', 'flow:skip:website')],
    cancelRow(),
  ]);
}

async function promptTwitter(chatId, userId, session) {
  session.launch.stage = 'twitter';
  saveSession(userId, session);
  const label = session.launch.kind === 'presale' ? 'Presale step 12' : 'Step 11 of 12';
  await sendMessage(chatId, `${label}: Send your <b>X / Twitter</b> link or @handle, or tap Skip.`, [
    [btn('Skip', 'flow:skip:twitter')],
    cancelRow(),
  ]);
}

async function promptTelegram(chatId, userId, session) {
  session.launch.stage = 'telegram';
  saveSession(userId, session);
  const label = session.launch.kind === 'presale' ? 'Presale step 13' : 'Step 12 of 12';
  await sendMessage(chatId, `${label}: Send your <b>Telegram</b> link or @handle, or tap Skip.`, [
    [btn('Skip', 'flow:skip:telegram')],
    cancelRow(),
  ]);
}

async function applySupply(chatId, userId, session, raw) {
  const supply = parseSupplyInput(raw);
  if (!supply) {
    await sendMessage(chatId, 'Supply must be a whole number from 1 to 1 quadrillion. Try again, or tap a button.', [
      [btn('100M', 'flow:supply:100000000'), btn('1B', 'flow:supply:1000000000')],
      cancelRow(),
    ]);
    return;
  }
  session.launch.supply = supply;
  if (session.launch.kind === 'presale') await promptDev(chatId, userId, session);
  else await promptLiquidity(chatId, userId, session);
}

async function applyLiquidity(chatId, userId, session, raw) {
  const liquidity = parseLiquidity(String(raw).trim());
  if (!liquidity) {
    await sendMessage(chatId, 'Enter 10 XRP or more, with up to 6 decimals.', [
      [btn('10 XRP', 'flow:liq:10'), btn('50 XRP', 'flow:liq:50')],
      [btn('100 XRP', 'flow:liq:100'), btn('500 XRP', 'flow:liq:500')],
      cancelRow(),
    ]);
    return;
  }
  session.launch.liquidityXrp = liquidity.raw;
  session.launch.devPercent = 0;
  await promptTradingFee(chatId, userId, session);
}

async function applyDev(chatId, userId, session, raw) {
  const launch = session.launch;
  const value = Number(String(raw).trim().replace(/%$/, ''));
  if (launch.kind === 'presale') {
    if (!Number.isInteger(value) || value < 0 || value > PRESALE_MAX_DEV_PERCENT) {
      await sendMessage(chatId, `Send a whole number from 0 to ${PRESALE_MAX_DEV_PERCENT}.`, [cancelRow()]);
      return;
    }
    launch.devPercent = value;
    const split = splitPresaleSupply(launch.supply, value);
    await promptPresaleGoal(chatId, userId, session, split);
    return;
  }
  const liquidity = parseLiquidity(launch.liquidityXrp);
  const maxDev = tierMaxDevPercent(liquidity.xrp);
  if (!Number.isInteger(value) || value < 0 || value > maxDev) {
    await sendMessage(chatId, `Send a whole number from 0 to ${maxDev}.`, [cancelRow()]);
    return;
  }
  launch.devPercent = value;
  launch.devMode = null;
  launch.escrowFinishAfter = null;
  if (value > 0) await promptEscrow(chatId, userId, session);
  else await promptLogo(chatId, userId, session);
}

/* ---------- Presale launch flow (bot) ---------- */

async function promptPresaleGoal(chatId, userId, session, split = null) {
  const launch = session.launch;
  launch.stage = 'presaleGoal';
  saveSession(userId, session);
  const shares = split ?? splitPresaleSupply(launch.supply, launch.devPercent);
  await sendMessage(
    chatId,
    `Presale step 6: Send the <b>funding goal</b> in XRP (minimum 10 XRP).\n\n` +
      `Dev gets ${fmtPercent(launch.devPercent)} · investors ${fmtPercent(shares.investorPercent)} · AMM pool ${fmtPercent(shares.lpPercent)}.\n` +
      'The goal is the target raise. The XRP raised opens the AMM pool at launch.\n\n' +
      'Example: 100',
    [
      [btn('50 XRP', 'presale:goal:50'), btn('100 XRP', 'presale:goal:100')],
      [btn('500 XRP', 'presale:goal:500'), btn('1,000 XRP', 'presale:goal:1000')],
      cancelRow(),
    ],
  );
}

async function applyPresaleGoal(chatId, userId, session, raw) {
  const launch = session.launch;
  if (launch.kind !== 'presale' || launch.stage !== 'presaleGoal') {
    await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
    return;
  }
  const goal = parseLiquidity(String(raw ?? '').trim().replace(/,/g, ''));
  if (!goal) {
    await sendMessage(chatId, 'Enter 10 XRP or more, with up to 6 decimals. Example: 100', [cancelRow()]);
    return;
  }
  launch.goalXrp = goal.raw;
  launch.stage = 'presaleSoftCap';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `Presale step 7: Send the <b>soft cap</b> in XRP (10 XRP up to the ${fmtXrp(goal.raw)} XRP goal), or tap “Same as goal”.\n\n` +
      'If the presale raises less than the soft cap, every contribution goes back to the wallet that sent it.',
    [[btn('Same as goal', 'presale:softcap:goal')], cancelRow()],
  );
}

async function applyPresaleSoftCap(chatId, userId, session, raw) {
  const launch = session.launch;
  if (launch.kind !== 'presale' || launch.stage !== 'presaleSoftCap') {
    await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
    return;
  }
  const goal = parseLiquidity(launch.goalXrp);
  const value = String(raw ?? '').trim().toLowerCase();
  if (['goal', 'same', 'same as goal'].includes(value)) {
    launch.softCapXrp = launch.goalXrp;
  } else {
    const soft = parseLiquidity(value.replace(/,/g, ''));
    if (!soft) {
      await sendMessage(chatId, 'Enter 10 XRP or more, with up to 6 decimals, or tap “Same as goal”.', [
        [btn('Same as goal', 'presale:softcap:goal')],
        cancelRow(),
      ]);
      return;
    }
    if (goal && soft.drops > goal.drops) {
      await sendMessage(chatId, `The soft cap cannot be more than the goal (${fmtXrp(launch.goalXrp)} XRP). Try again.`, [
        [btn('Same as goal', 'presale:softcap:goal')],
        cancelRow(),
      ]);
      return;
    }
    launch.softCapXrp = soft.raw;
  }
  launch.stage = 'presaleDuration';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `Presale step 8: Send the <b>presale duration</b> in hours (${PRESALE_MIN_DURATION_HOURS} to ${PRESALE_MAX_DURATION_HOURS}).\n\n` +
      'Contributions are open until the time runs out or the goal is reached.\nThe token goes live 1 hour after the presale ends.',
    [
      [btn('6 hours', 'presale:dur:6'), btn('24 hours', 'presale:dur:24')],
      [btn('3 days', 'presale:dur:72'), btn('7 days', 'presale:dur:168')],
      cancelRow(),
    ],
  );
}

async function applyPresaleDuration(chatId, userId, session, raw) {
  const launch = session.launch;
  if (launch.kind !== 'presale' || launch.stage !== 'presaleDuration') {
    await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
    return;
  }
  const hours = Number(String(raw ?? '').trim().replace(/h|hours?/gi, '').trim());
  if (!Number.isInteger(hours) || hours < PRESALE_MIN_DURATION_HOURS || hours > PRESALE_MAX_DURATION_HOURS) {
    await sendMessage(
      chatId,
      `Send a whole number of hours from ${PRESALE_MIN_DURATION_HOURS} to ${PRESALE_MAX_DURATION_HOURS}. Example: 24`,
      [
        [btn('6 hours', 'presale:dur:6'), btn('24 hours', 'presale:dur:24')],
        [btn('3 days', 'presale:dur:72'), btn('7 days', 'presale:dur:168')],
        cancelRow(),
      ],
    );
    return;
  }
  launch.durationHours = hours;
  launch.stage = 'presaleLock';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    'Presale step 9: How long should the <b>dev tokens</b> stay locked in escrow after the token goes live?\n\n' +
      'The tokens go to your wallet when the lock ends.',
    [
      [btn('2 weeks', 'presale:lock:14'), btn('1 month', 'presale:lock:30')],
      cancelRow(),
    ],
  );
}

async function applyPresaleLock(chatId, userId, session, raw) {
  const launch = session.launch;
  if (launch.kind !== 'presale' || launch.stage !== 'presaleLock') {
    await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
    return;
  }
  const days = Number(raw);
  if (!PRESALE_LOCK_DAYS.includes(days)) {
    await sendMessage(chatId, 'Choose 2 weeks or 1 month.', [
      [btn('2 weeks', 'presale:lock:14'), btn('1 month', 'presale:lock:30')],
      cancelRow(),
    ]);
    return;
  }
  launch.devLockDays = days;
  await promptLogo(chatId, userId, session);
}

async function applyLink(chatId, userId, session, field, raw, barePrefix) {
  let value = null;
  if (!isSkip(raw)) {
    try {
      value = normalizeUrl(String(raw).trim(), { allowBare: barePrefix });
    } catch (error) {
      await sendMessage(chatId, esc(error.message || 'That link is not valid.') + ' Try again, or tap Skip.', [
        [btn('Skip', `flow:skip:${field}`)],
        cancelRow(),
      ]);
      return false;
    }
  }
  session.launch[field] = value;
  if (field === 'website') await promptTwitter(chatId, userId, session);
  else if (field === 'twitter') await promptTelegram(chatId, userId, session);
  else {
    session.launch.stage = 'confirm';
    saveSession(userId, session);
    await sendConfirm(chatId, userId, session.network, session.launch);
  }
  return true;
}

async function handleLaunchText(chatId, userId, session, text) {
  const launch = session.launch;
  switch (launch.stage) {
    case 'name': {
      const name = text.trim();
      if (name.length < 1 || name.length > 40) {
        await sendMessage(chatId, 'Token name must be 1 to 40 characters. Try again.', [cancelRow()]);
        return;
      }
      launch.name = name;
      await promptTicker(chatId, userId, session);
      return;
    }
    case 'ticker': {
      const ticker = text.trim().toUpperCase();
      if (!/^[A-Z0-9]{3,20}$/.test(ticker) || ticker === 'XRP') {
        await sendMessage(chatId, 'Ticker must be 3 to 20 letters or numbers, and not XRP. Try again.', [cancelRow()]);
        return;
      }
      launch.ticker = ticker;
      await promptDescription(chatId, userId, session);
      return;
    }
    case 'description': {
      if (!isSkip(text) && text.length > 280) {
        await sendMessage(chatId, 'Description must be 280 characters or less. Try again.', [
          [btn('Skip', 'flow:skip:description')],
          cancelRow(),
        ]);
        return;
      }
      launch.description = isSkip(text) ? '' : text.trim();
      await promptSupply(chatId, userId, session);
      return;
    }
    case 'supply':
      await applySupply(chatId, userId, session, text);
      return;
    case 'liquidity':
      await applyLiquidity(chatId, userId, session, text);
      return;
    case 'tradingFee':
      await applyTradingFeePercent(chatId, userId, session, text);
      return;
    case 'dev':
      await applyDev(chatId, userId, session, text);
      return;
    case 'presaleGoal':
      await applyPresaleGoal(chatId, userId, session, text);
      return;
    case 'presaleSoftCap':
      await applyPresaleSoftCap(chatId, userId, session, text);
      return;
    case 'presaleDuration':
      await applyPresaleDuration(chatId, userId, session, text);
      return;
    case 'presaleLock':
      await applyPresaleLock(chatId, userId, session, text);
      return;
    case 'mode':
      await sendMessage(chatId, 'Choose Instant launch or Presale (resale) with the buttons above, or send /cancel.', [
        [btn('Instant launch', 'launch:mode:instant'), btn('Presale (resale)', 'launch:mode:presale')],
        cancelRow(),
      ]);
      return;
    case 'escrow':
      await promptEscrow(chatId, userId, session);
      return;
    case 'escrowTime': {
      const iso = parseReleaseTime(text);
      if (!iso) {
        await sendMessage(
          chatId,
          'Send a future time in UTC as <code>YYYY-MM-DD HH:MM</code> or <code>YYYY-MM-DD HH:MM:SS</code>. Example: <code>2027-01-01 12:00</code>',
          [cancelRow()],
        );
        return;
      }
      launch.devMode = 'escrow';
      launch.escrowFinishAfter = iso;
      await promptLogo(chatId, userId, session);
      return;
    }
    case 'logo':
      await sendMessage(chatId, 'Send an image (PNG, JPG, WEBP or GIF, up to 10 MB), or tap Skip.', [
        [btn('Skip', 'flow:skip:logo')],
        cancelRow(),
      ]);
      return;
    case 'website':
      await applyLink(chatId, userId, session, 'website', text, null);
      return;
    case 'twitter':
      await applyLink(chatId, userId, session, 'twitter', text, 'https://x.com/');
      return;
    case 'telegram':
      await applyLink(chatId, userId, session, 'telegram', text, 'https://t.me/');
      return;
    case 'confirm':
      await sendMessage(chatId, 'Use the buttons on the confirmation message, or send /cancel.', [cancelRow()]);
      return;
    default:
      await startLaunch(chatId, userId, session.network);
  }
}

async function handleLaunchSkip(chatId, userId, session, field) {
  const launch = session.launch;
  if (launch.stage !== field) {
    await sendMessage(chatId, 'That step is already done. Continue with the current step.', [cancelRow()]);
    return;
  }
  if (field === 'description') {
    launch.description = '';
    await promptSupply(chatId, userId, session);
  } else if (field === 'logo') {
    launch.logoUrl = null;
    await promptWebsite(chatId, userId, session);
  } else if (field === 'website') {
    launch.website = null;
    await promptTwitter(chatId, userId, session);
  } else if (field === 'twitter') {
    launch.twitter = null;
    await promptTelegram(chatId, userId, session);
  } else if (field === 'telegram') {
    launch.telegram = null;
    launch.stage = 'confirm';
    saveSession(userId, session);
    await sendConfirm(chatId, userId, session.network, launch);
  }
}

async function handleLaunchImage(chatId, userId, session, msg) {
  const launch = session.launch;
  if (launch.stage !== 'logo') {
    await sendMessage(chatId, 'No image is needed for this step. Continue with the current step.', [cancelRow()]);
    return;
  }
  const fileId = msg.photo?.length
    ? msg.photo[msg.photo.length - 1].file_id
    : msg.document?.file_id;
  if (!fileId) {
    await sendMessage(chatId, 'Send an image, or tap Skip.', [[btn('Skip', 'flow:skip:logo')], cancelRow()]);
    return;
  }
  try {
    const buffer = await downloadTelegramFile(fileId);
    const mime = imageMime(buffer);
    if (!mime) throw new Error('That file is not a PNG, JPG, WEBP or GIF image.');
    const id = crypto.randomUUID();
    insertAsset({ id, mime, data: buffer, telegramFileId: fileId, createdAt: new Date().toISOString() });
    launch.logoUrl = `/api/assets/${id}`;
    launch.stage = 'website';
    saveSession(userId, session);
  } catch (error) {
    console.error('[bot] launch image failed:', error?.message ?? error);
    await sendMessage(chatId, `${esc(error.message || 'Could not save that image.')} Try again, or tap Skip.`, [
      [btn('Skip', 'flow:skip:logo')],
      cancelRow(),
    ]);
    return;
  }
  await sendMessage(chatId, 'Logo saved.');
  await promptWebsite(chatId, userId, session);
}

async function sendConfirm(chatId, userId, network, launch) {
  if (launch.kind === 'presale') {
    await sendPresaleConfirm(chatId, userId, network, launch);
    return;
  }
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  const netInfo = NETWORK_MAP[network];
  const liquidity = parseLiquidity(launch.liquidityXrp);
  const feeDrops = launchFeeDrops(liquidity.drops);
  const { dev, pool } = splitSupply(launch.supply, launch.devPercent);
  const devMode = devModeOf(launch);

  let costs;
  let reserves;
  let state;
  try {
    reserves = await getLaunchReserves(network);
    costs = estimateServerLaunch({
      liquidityDrops: liquidity.drops,
      devPercent: launch.devPercent,
      baseDrops: reserves.baseDrops,
      incDrops: reserves.incDrops,
      feeDrops,
      escrow: devMode === 'escrow',
      claimLater: devMode === 'later',
    });
    state = await getAccountState(network, walletRow.address);
  } catch (error) {
    await sendMessage(chatId, `Could not read the XRP Ledger right now: ${esc(error.message)}. Try again in a moment.`, [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }

  const ownerReserve = reserves.baseDrops + state.ownerCount * reserves.incDrops;
  const spendable = state.exists ? state.balanceDrops - ownerReserve : 0n;
  const shortfall = costs.requiredSpendable - spendable;
  // A new account also needs the base reserve before it can spend anything.
  const needed = !state.exists ? reserves.baseDrops + costs.requiredSpendable : shortfall > 0n ? shortfall : 0n;

  const lines = [
    `<b>Final check: launch $${esc(launch.ticker)}?</b>`,
    '',
    `Network: <b>${netInfo.label}</b>`,
    `Name: ${esc(launch.name)}`,
    `Ticker: $${esc(launch.ticker)}`,
    `Supply: ${fmtToken(launch.supply)}`,
    `Pool liquidity: <b>${fmtXrp(launch.liquidityXrp)} XRP</b>`,
    `AMM trading fee: <b>${fmtPercent(launch.tradingFeePercent)}</b>`,
    `Dev claim: <b>${launch.devPercent}%</b> · ${fmtToken(dev.toString())} ${esc(launch.ticker)}`,
    `Dev tokens: ${
      devMode === 'escrow'
        ? `escrow until <b>${fmtUnix(Math.floor(Date.parse(launch.escrowFinishAfter) / 1000))}</b>, then to your wallet`
        : devMode === 'later'
          ? 'locked on-chain until you claim in My tokens'
          : 'claim to your wallet at launch'
    }`,
    `Pool supply: ${fmtToken(pool.toString())} ${esc(launch.ticker)}`,
    `Launch fee (${LAUNCH_FEE_PERCENT}% of LP): <b>${fmtDrops(feeDrops)} XRP</b>`,
    `XRP needed for launch: <b>${fmtDrops(costs.requiredSpendable)} XRP</b>`,
    `Wallet balance: ${fmtDrops(state.balanceDrops)} XRP`,
    `Available after reserve: ${fmtDrops(spendable > 0n ? spendable : 0n)} XRP`,
    '',
  ];

  if (needed > 0n) {
    const amount = dropsToXrpString(needed);
    lines.push(
      `You need <b>${fmtXrp(amount)} more XRP</b> to launch.`,
      'Fund the wallet from an external wallet with the button below. The bot will message you when the XRP arrives.',
    );
    let request = null;
    try {
      request = await createFundingRequest(userId, network, walletRow.address, amount);
    } catch {
      request = null;
    }
    const keyboard = [];
    if (request) keyboard.push([btn('I sent XRP — check now', `fund:check:${request.id}`)]);
    keyboard.push([btn('Cancel launch', 'flow:cancel')]);
    await sendMessage(chatId, lines.join('\n'), keyboard);
    return;
  }

  lines.push(
    'You have enough XRP. The lock steps cannot be undone: LP is locked forever and the issuer keys are burned.',
  );
  await sendMessage(chatId, lines.join('\n'), [
    [btn(`Launch $${launch.ticker}`, 'flow:confirm')],
    [btn('Cancel', 'flow:cancel')],
  ]);
}

async function sendPresaleConfirm(chatId, userId, network, launch) {
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  const netInfo = NETWORK_MAP[network];
  const split = splitPresaleSupply(launch.supply, launch.devPercent);

  let costs;
  let reserves;
  let state;
  try {
    reserves = await getLaunchReserves(network);
    costs = await presaleSetupInfo(network, launch.devPercent);
    state = await getAccountState(network, walletRow.address);
  } catch (error) {
    await sendMessage(chatId, `Could not read the XRP Ledger right now: ${esc(error.message)}. Try again in a moment.`, [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }

  const totalDrops = BigInt(costs.totalDrops);
  const ownerReserve = state.ownerCount * reserves.incDrops + reserves.baseDrops;
  const spendable = state.exists ? state.balanceDrops - ownerReserve : 0n;
  const shortfall = totalDrops - spendable;
  const needed = !state.exists ? ownerReserve + totalDrops : shortfall > 0n ? shortfall : 0n;

  const lines = [
    `<b>Final check: create the $${esc(launch.ticker)} presale?</b>`,
    '',
    `Network: <b>${netInfo.label}</b>`,
    `Name: ${esc(launch.name)}`,
    `Ticker: $${esc(launch.ticker)}`,
    `Supply: ${fmtToken(launch.supply)}`,
    `Dev allocation: <b>${launch.devPercent}%</b> · ${fmtToken(split.dev.toString())} ${esc(launch.ticker)}`,
    `Dev lock: <b>${launch.devLockDays === 14 ? '2 weeks' : '1 month'}</b> after the token goes live`,
    `Presale investors: <b>${fmtPercent(split.investorPercent)}</b> · ${fmtToken(split.investors.toString())} ${esc(launch.ticker)}`,
    `AMM pool: <b>${fmtPercent(split.lpPercent)}</b> · ${fmtToken(split.lp.toString())} ${esc(launch.ticker)}`,
    `Funding goal: <b>${fmtXrp(launch.goalXrp)} XRP</b>`,
    `Soft cap: <b>${fmtXrp(launch.softCapXrp)} XRP</b>`,
    `Presale duration: <b>${launch.durationHours} hour${launch.durationHours === 1 ? '' : 's'}</b>`,
    'Token goes live: <b>1 hour after the presale ends</b>, only if the soft cap is met',
    '',
    `Service fee (to fee wallet): <b>${fmtDrops(costs.feeDrops)} XRP</b>`,
    `Issuer + escrow reserves: ${fmtDrops(BigInt(costs.issuerFundingDrops) + BigInt(costs.escrowFundingDrops))} XRP`,
    split.dev > 0n ? `Dev trust line reserve: ${fmtDrops(costs.devTrustReserveDrops)} XRP (stays in your wallet)` : '',
    `Network fee buffer: ${fmtDrops(costs.feeBufferDrops)} XRP`,
    `XRP needed now: <b>${fmtDrops(costs.totalDrops)} XRP</b>`,
    `Wallet balance: ${fmtDrops(state.balanceDrops)} XRP`,
    `Available after reserve: ${fmtDrops(spendable > 0n ? spendable : 0n)} XRP`,
    '',
  ].filter((line) => line !== '');

  if (needed > 0n) {
    const amount = dropsToXrpString(needed);
    lines.push(
      `You need <b>${fmtXrp(amount)} more XRP</b> to create this presale.`,
      'Fund the wallet from an external wallet with the button below. The bot will message you when the XRP arrives.',
    );
    let request = null;
    try {
      request = await createFundingRequest(userId, network, walletRow.address, amount);
    } catch {
      request = null;
    }
    const keyboard = [];
    if (request) keyboard.push([btn('I sent XRP — check now', `fund:check:${request.id}`)]);
    keyboard.push([btn('Cancel presale', 'flow:cancel')]);
    await sendMessage(chatId, lines.join('\n'), keyboard);
    return;
  }

  lines.push('The service fee is sent now. If the soft cap is not met, every contribution goes back to its wallet.');
  await sendMessage(chatId, lines.join('\n'), [
    [btn(`Create $${launch.ticker} presale`, 'presale:confirm')],
    [btn('Cancel', 'flow:cancel')],
  ]);
}

async function handlePresaleConfirm(chatId, userId, network, callbackId, messageId) {
  const session = loadSession(userId);
  if (session.state !== 'launch' || session.launch?.kind !== 'presale' || session.launch?.stage !== 'confirm') {
    if (callbackId) await answerCallback(callbackId, 'This presale is no longer active. Start again with /launch.', true);
    return;
  }
  if (session.launching) {
    if (callbackId) await answerCallback(callbackId, 'This presale is already being created.');
    return;
  }
  const launch = session.launch;
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    if (callbackId) await answerCallback(callbackId, 'Create a wallet first.', true);
    resetSession(userId, network);
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    if (callbackId) await answerCallback(callbackId, 'Unlock your wallet first.');
    await promptUnlock(chatId, userId, network, { then: 'presaleConfirm', launch });
    return;
  }
  const secret = secretForRow(walletRow);
  if (secret) rememberKey(userId, network, secret);
  session.launching = true;
  saveSession(userId, session);
  if (callbackId) await answerCallback(callbackId, 'Creating presale…');
  const progress = '<b>Creating your presale…</b>\n\nPaying the service fee and funding the escrow. Keep this chat open.';
  if (messageId) await editMessage(chatId, messageId, progress);
  else await sendMessage(chatId, progress);
  try {
    const presale = await createPresaleFromWallet({
      wallet,
      input: {
        network,
        ticker: launch.ticker,
        supply: launch.supply,
        devPercent: launch.devPercent,
        goalXrp: launch.goalXrp,
        softCapXrp: launch.softCapXrp,
        durationHours: launch.durationHours,
        devLockDays: launch.devLockDays,
        tradingFee: DEFAULT_TRADING_FEE,
        name: launch.name,
        description: launch.description ?? '',
        logoUrl: launch.logoUrl ?? null,
        website: launch.website ?? null,
        twitter: launch.twitter ?? null,
        telegram: launch.telegram ?? null,
        telegramUserId: String(userId),
      },
    });
    forgetLaunchResume(userId, network);
    resetSession(userId, network);
    const text =
      `<b>Presale live: $${esc(presale.ticker)}</b>\n\n` +
      `Name: ${esc(presale.name)}\n` +
      `Network: <b>${NETWORK_MAP[network].label}</b>\n` +
      `Goal: <b>${fmtDrops(presale.goalDrops)} XRP</b>\n` +
      `Soft cap: ${fmtDrops(presale.softCapDrops)} XRP\n` +
      `Dev: <b>${presale.devPercent}%</b> · ${fmtToken(presale.devTokens)} ${esc(presale.ticker)} locked ${presale.devLockDays === 14 ? '2 weeks' : '1 month'} after launch\n` +
      `Investors: ${fmtPercent(presale.investorPercent)} · AMM pool: ${fmtPercent(presale.lpPercent)}\n` +
      `Presale ends: <b>${fmtUnix(presale.endsAt)}</b>\n` +
      `Token goes live: <b>${fmtUnix(presale.endsAt + PRESALE_GO_LIVE_DELAY_SECONDS)}</b> (1 hour after the presale ends, if the soft cap is met)\n` +
      `Service fee paid: <b>${fmtDrops(presale.feeDrops)} XRP</b>\n` +
      `Issuer: <code>${presale.issuer}</code>\n` +
      `Escrow: <code>${presale.escrow}</code>\n\n` +
      'Contributors can open /presales and tap Contribute. The bot posts to the Ember group when the presale goes live and when it is 25%, 50% and 100% filled.';
    await sendMessage(chatId, text, [
      [btn('View presale', `presale:view:${presale.id}`)],
      [btn('Launch another', 'menu:launch'), btn('Main menu', 'menu:home')],
    ]);
  } catch (error) {
    console.error('[presale] create failed:', error?.message ?? error);
    session.launching = false;
    saveSession(userId, session);
    await sendMessage(
      chatId,
      `<b>Presale was not created.</b>\n\n${esc(error?.message || 'unknown error')}\n\nCheck your wallet transactions before you try again.`,
      [
        [btn('Try again', 'presale:confirm'), btn('Cancel', 'flow:cancel')],
        [btn('Main menu', 'menu:home')],
      ],
    );
  }
}

/* ---------- Presales: list, detail and contributions ---------- */

function presalePercent(presale) {
  const goal = BigInt(presale.goalDrops ?? '0');
  const raised = BigInt(presale.raisedDrops ?? '0');
  if (goal <= 0n) return 0;
  return Math.min(100, Number((raised * 100n) / goal));
}

function presaleStatusLabel(presale) {
  switch (presale.status) {
    case 'live':
      return `live · ends ${fmtUnix(presale.endsAt)}`;
    case 'filled':
    case 'launching':
      return `full · goes live ${fmtUnix(presale.launchAt)}`;
    case 'launched':
      return 'live on AMM';
    case 'failed':
      return 'failed · refunding';
    case 'refunded':
      return 'failed · refunded';
    default:
      return String(presale.status);
  }
}

async function showPresales(chatId, userId, network) {
  const stats = presaleStats(network);
  const presales = listPresales({
    network,
    statuses: ['live', 'filled', 'launching', 'launched', 'failed'],
    limit: 8,
  });
  const lines = [
    `<b>Presales on ${NETWORK_MAP[network].label}</b>`,
    '',
    `Total XRP raised in presales: <b>${fmtDrops(stats.xrpRaisedDrops)} XRP</b>`,
    `Projects launched with presales: <b>${stats.presalesLaunched}</b>`,
    `Live presales: <b>${stats.presalesActive}</b>`,
    '',
  ];
  const keyboard = [];
  if (!presales.length) {
    lines.push('No presales yet. Start one with /launch → Presale (resale).');
  }
  for (const p of presales) {
    lines.push(
      `$${esc(p.ticker)} — ${esc(p.name)}\n` +
        `${fmtDrops(p.raisedDrops)} / ${fmtDrops(p.goalDrops)} XRP (${presalePercent(p)}%) · ${esc(presaleStatusLabel(p))}`,
    );
    keyboard.push([btn(`$${p.ticker} — ${presaleStatusLabel(p)}`, `presale:view:${p.id}`)]);
  }
  keyboard.push([btn('Launch a presale', 'menu:launch'), btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, lines.join('\n'), keyboard);
}

async function showPresaleDetail(chatId, userId, network, presaleId) {
  const p = getPresale(presaleId);
  if (!p) {
    await sendMessage(chatId, 'Presale not found.', [[btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')]]);
    return;
  }
  const lines = [
    `<b>$${esc(p.ticker)} — ${esc(p.name)}</b>`,
    '',
    `Status: <b>${esc(presaleStatusLabel(p))}</b>`,
    `Network: ${NETWORK_MAP[p.network]?.label ?? p.network}`,
    `Raised: <b>${fmtDrops(p.raisedDrops)} XRP</b> of ${fmtDrops(p.goalDrops)} XRP goal (${presalePercent(p)}%)`,
    `Soft cap: ${fmtDrops(p.softCapDrops)} XRP`,
    p.status === 'live' && p.endsAt ? `Ends: ${fmtUnix(p.endsAt)}` : '',
    p.launchAt ? `Token goes live: ${fmtUnix(p.launchAt)} (1 hour after the presale ends)` : '',
    `Supply: ${fmtToken(p.supply)}`,
    `Dev: ${fmtPercent(p.devPercent)} · locked ${p.devLockDays === 14 ? '2 weeks' : '1 month'} after launch`,
    `Presale investors: ${fmtPercent(p.investorPercent)} · AMM pool: ${fmtPercent(p.lpPercent)}`,
    `Issuer: <code>${p.issuer}</code>`,
    `Escrow: <code>${p.escrow}</code>`,
    p.description ? `\n${esc(p.description)}` : '',
  ].filter(Boolean);
  const mine = listPresaleContributionsByUser(userId, network).filter(
    (c) => c.presale_id === p.id && c.status === 'confirmed',
  );
  if (mine.length) {
    const total = mine.reduce((sum, c) => sum + BigInt(c.drops), 0n);
    lines.push('', `Your contribution: <b>${fmtDrops(total)} XRP</b>`);
  }
  const keyboard = [];
  if (p.status === 'live') keyboard.push([btn('Contribute', `presale:contribute:${p.id}`)]);
  if (p.status === 'launched' && p.tokenId) keyboard.push([btn('View token', `trade:pos:${p.tokenId}`)]);
  keyboard.push([btn('Refresh', `presale:view:${p.id}`), btn('All presales', 'menu:presales')]);
  keyboard.push([btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, lines.join('\n'), keyboard);
}

async function startPresaleContribute(chatId, userId, network, presaleId) {
  const presale = getPresale(presaleId);
  if (!presale) {
    await sendMessage(chatId, 'Presale not found.', [[btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')]]);
    return;
  }
  if (presale.status !== 'live') {
    await sendMessage(chatId, `This presale is not open for contributions. Status: ${esc(presaleStatusLabel(presale))}.`, [
      [btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const nowUnix = Math.floor(Date.now() / 1000);
  if (presale.endsAt && nowUnix >= presale.endsAt) {
    await sendMessage(chatId, 'This presale has ended.', [[btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')]]);
    return;
  }
  if (!getBotWallet(userId, network)) {
    await sendWallet(chatId, userId, network, { created: true });
    await sendMessage(chatId, 'Fund your wallet, then open Presales and tap Contribute again.', [
      [btn('Fund wallet', 'menu:fund')],
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const walletRow = getBotWallet(userId, network);
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await promptUnlock(chatId, userId, network, { then: 'presaleContribute', presaleId });
    return;
  }
  const remaining = BigInt(presale.goalDrops) - BigInt(presale.raisedDrops);
  const session = { state: 'presaleContribute', network, contribute: { presaleId } };
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `<b>Contribute to $${esc(presale.ticker)}</b>\n\n` +
      `Raised: <b>${fmtDrops(presale.raisedDrops)} / ${fmtDrops(presale.goalDrops)} XRP</b> (${presalePercent(presale)}%)\n` +
      `Room left: <b>${fmtDrops(remaining)} XRP</b>\n` +
      `Soft cap: ${fmtDrops(presale.softCapDrops)} XRP. If the soft cap is not met, your XRP goes back to your wallet.\n\n` +
      `Send the XRP amount to contribute (minimum ${fmtDrops(PRESALE_MIN_CONTRIBUTION_DROPS)} XRP).\n` +
      `The bot sends the XRP from your wallet <code>${wallet.address}</code> to the presale escrow. The first contribution opens the token trust line in your wallet (0.2 XRP reserve).\n\n` +
      `Presale ends: ${fmtUnix(presale.endsAt)}`,
    [[btn('Cancel', 'flow:cancel')]],
  );
}

async function executePresaleContribution(chatId, userId, network, presaleId, rawAmount) {
  const presale = getPresale(presaleId);
  if (!presale || presale.network !== network) {
    resetSession(userId, network);
    await sendMessage(chatId, 'Presale not found.', [[btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')]]);
    return;
  }
  if (presale.status !== 'live') {
    resetSession(userId, network);
    await sendMessage(chatId, `This presale is not open for contributions anymore. Status: ${esc(presaleStatusLabel(presale))}.`, [
      [btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const drops = parseContributionDrops(rawAmount);
  if (!drops) {
    await sendMessage(
      chatId,
      `Send a valid XRP amount (minimum ${fmtDrops(PRESALE_MIN_CONTRIBUTION_DROPS)} XRP, up to 6 decimals), or send /cancel.`,
      [cancelRow()],
    );
    return;
  }
  const remaining = BigInt(presale.goalDrops) - BigInt(presale.raisedDrops);
  if (drops > remaining) {
    await sendMessage(
      chatId,
      `The presale is almost full. You can contribute up to ${fmtDrops(remaining)} XRP. Send a smaller amount, or send /cancel.`,
      [cancelRow()],
    );
    return;
  }
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    resetSession(userId, network);
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await promptUnlock(chatId, userId, network, {
      then: 'presaleContributeAmount',
      presaleId,
      amount: drops.toString(),
    });
    return;
  }
  resetSession(userId, network);
  await sendMessage(chatId, `Sending <b>${fmtDrops(drops)} XRP</b> to the $${esc(presale.ticker)} presale escrow…`);
  try {
    const result = await contributeToPresale({
      presaleId,
      wallet,
      amountDrops: drops,
      telegramUserId: String(userId),
    });
    const updated = result.presale;
    const mine = listPresaleContributionsByUser(userId, network)
      .filter((c) => c.presale_id === presaleId && c.status === 'confirmed')
      .reduce((sum, c) => sum + BigInt(c.drops), 0n);
    const lines = [
      `<b>Contribution confirmed: $${esc(updated.ticker)}</b>`,
      '',
      `Sent: <b>${fmtDrops(drops)} XRP</b>`,
      result.trustHash ? 'Trust line opened for the token (0.2 XRP reserve in your wallet).' : '',
      `Presale raised: <b>${fmtDrops(updated.raisedDrops)} / ${fmtDrops(updated.goalDrops)} XRP</b> (${presalePercent(updated)}%)`,
      `Your total contribution: <b>${fmtDrops(mine)} XRP</b>`,
      updated.status === 'filled'
        ? `The presale is full. The token goes live at ${fmtUnix(updated.launchAt)}.`
        : `The presale ends at ${fmtUnix(updated.endsAt)}.`,
      `If the soft cap is not met, your XRP goes back to <code>${wallet.address}</code>.`,
      '',
      `Tx: ${explorerTx(network, result.txHash)}`,
    ].filter(Boolean);
    await sendMessage(chatId, lines.join('\n'), [
      [btn('Presale', `presale:view:${presaleId}`), btn('Presales', 'menu:presales')],
      [btn('Main menu', 'menu:home')],
    ]);
  } catch (error) {
    console.error('[presale] contribution failed:', error?.message ?? error);
    await sendMessage(chatId, `Contribution failed: ${esc(error?.message || 'unknown error')}`, [
      [btn('Try again', `presale:contribute:${presaleId}`), btn('Main menu', 'menu:home')],
    ]);
  }
}

function progressText(ticker, network, stepIds, statuses, devMode = 'claim') {
  const lines = [`<b>Launching $${esc(ticker)} on ${NETWORK_MAP[network].label}…</b>`, ''];
  for (const id of stepIds) {
    const status = statuses[id] ?? 'pending';
    const mark = status === 'done' ? '✅' : status === 'active' ? '⏳' : status === 'error' ? '❌' : '▫️';
    lines.push(`${mark} ${stepLabel(id, devMode)}`);
  }
  lines.push('', 'Keep this chat open. Do not start another launch.');
  return lines.join('\n');
}

async function verifyLaunchWithRetry({ network, issuer, pool, currencyCode, feeHash, owner, feeAddress, feeDrops }) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const verified = await verifyLaunchOnChain({ network, issuer, pool, currencyCode });
      await verifyFeePaymentOnChain({ network, hash: feeHash, owner, feeAddress, feeDrops });
      return verified;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(2500);
    }
  }
  throw lastError;
}

async function handleConfirmLaunch(chatId, userId, callbackId, messageId, resumeState = null) {
  const session = loadSession(userId);
  if (session.state !== 'launch' || session.launch?.stage !== 'confirm') {
    await answerCallback(callbackId, 'This launch is no longer active. Start again with /launch.', true);
    return;
  }
  if (session.launching) {
    await answerCallback(callbackId, 'This launch is already running.');
    return;
  }
  const network = session.network;
  const launch = session.launch;
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await answerCallback(callbackId, 'Create a wallet first.', true);
    resetSession(userId, network);
    await sendWallet(chatId, userId, network, { created: true });
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await answerCallback(callbackId, 'Unlock your wallet first.');
    await promptUnlock(chatId, userId, network, { then: 'launch', launch, resume: resumeState });
    return;
  }
  const secret = secretForRow(walletRow);
  if (secret) rememberKey(userId, network, secret);
  session.launching = true;
  saveSession(userId, session);
  if (callbackId) await answerCallback(callbackId, 'Launching…');

  const devMode = devModeOf(launch);
  console.log(`[launch] start $${launch.ticker} on ${network} for user ${userId} (dev: ${devMode})${resumeState ? ' resume' : ''}`);
  const escrowEnabled = devMode === 'escrow';
  const stepIds = launchStepIds(network, launch.devPercent, devMode);
  const statuses = {};
  if (resumeState?.completedSteps) {
    for (const id of resumeState.completedSteps) statuses[id] = 'done';
  }
  let liveCheckpoint = resumeState;
  const progress = progressText(launch.ticker, network, stepIds, statuses, devMode);
  let progressMessageId = messageId;
  if (messageId) {
    await editMessage(chatId, messageId, progress);
  } else {
    const sent = await sendMessage(chatId, progress);
    progressMessageId = sent?.message_id;
  }

  let lastEdit = 0;
  const refreshProgress = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastEdit < 1800) return;
    lastEdit = now;
    await editMessage(chatId, progressMessageId, progressText(launch.ticker, network, stepIds, statuses, devMode));
  };

  try {
    const feeInfo = getFeeInfo(network);
    const result = await executeServerLaunch(
      {
        network,
        wallet,
        ticker: launch.ticker,
        supply: launch.supply,
        liquidityXrp: launch.liquidityXrp,
        devPercent: launch.devPercent,
        tradingFee: launch.tradingFee ?? DEFAULT_TRADING_FEE,
        feeAddress: feeInfo.feeAddress,
        telegramUserId: String(userId),
        escrow: escrowEnabled ? { finishAfter: launch.escrowFinishAfter } : null,
        claimLater: devMode === 'later',
        resume: resumeState
          ? {
              issuerSeed: resumeState.issuerSeed,
              poolSeed: resumeState.poolSeed,
              claimCondition: resumeState.claimCondition,
              claimFulfillment: resumeState.claimFulfillment,
              claimMeta: resumeState.claimMeta,
              completedSteps: resumeState.completedSteps,
              txs: resumeState.txs,
              escrowMeta: resumeState.escrowMeta,
              ammCreateHash: resumeState.ammCreateHash,
              sniper: resumeState.sniper,
            }
          : null,
        onCheckpoint: (cp) => {
          liveCheckpoint = cp;
          const s = secretForRow(walletRow);
          if (s) rememberKey(userId, network, s);
        },
      },
      (event) => {
        statuses[event.id] = event.status;
        void refreshProgress(event.status === 'error');
      },
    );

    statuses.ammCreate = 'done';
    await refreshProgress(true);

    const verified = await verifyLaunchWithRetry({
      network,
      issuer: result.issuer,
      pool: result.pool,
      currencyCode: result.currencyCode,
      feeHash: result.txs.feePayment,
      owner: walletRow.address,
      feeAddress: result.feeAddress,
      feeDrops: result.feeDrops,
    });

    const now = new Date().toISOString();
    const token = {
      id: crypto.randomUUID(),
      network,
      issuer: result.issuer,
      owner: walletRow.address,
      pool: result.pool,
      name: launch.name,
      ticker: launch.ticker,
      description: launch.description ?? '',
      logoUrl: launch.logoUrl ?? null,
      website: launch.website ?? null,
      twitter: launch.twitter ?? null,
      telegram: launch.telegram ?? null,
      supply: launch.supply,
      liquidityXrp: launch.liquidityXrp,
      devPercent: launch.devPercent,
      poolPercent: 100 - launch.devPercent,
      tradingFee: launch.tradingFee ?? DEFAULT_TRADING_FEE,
      currencyCode: result.currencyCode,
      lpTokenCurrency: verified.lpTokenCurrency,
      lpTokenIssuer: verified.lpTokenIssuer,
      txs: result.txs,
      ammCreateHash: result.ammCreateHash,
      feePercent: LAUNCH_FEE_PERCENT,
      feeXrp: result.feeXrp,
      feeDrops: result.feeDrops,
      feeTxHash: result.txs.feePayment,
      feeAddress: result.feeAddress,
      issuerSeedEnc: liveCheckpoint?.issuerSeed ? encryptSecret(liveCheckpoint.issuerSeed) : null,
      poolSeedEnc: liveCheckpoint?.poolSeed ? encryptSecret(liveCheckpoint.poolSeed) : null,
      source: 'telegram',
      telegramUserId: String(userId),
      ...(() => {
        const slip = autoSlippagePercent(launch.liquidityXrp);
        return { buySlippage: slip.buy, sellSlippage: slip.sell };
      })(),
      createdAt: now,
      updatedAt: now,
    };
    insertToken(token);
    console.log(`[launch] done $${token.ticker} on ${network}: issuer ${token.issuer}`);
    syncTokenToRegistrySafe(token, `$${token.ticker}`);
    if (result.escrow) {
      insertDevEscrow({
        id: crypto.randomUUID(),
        network,
        tokenId: token.id,
        telegramUserId: String(userId),
        owner: result.escrow.owner,
        destination: result.escrow.owner,
        issuer: result.escrow.issuer,
        currencyCode: result.escrow.currencyCode,
        ticker: token.ticker,
        amount: result.escrow.amount,
        finishAfter: result.escrow.finishAfterUnix,
        cancelAfter: result.escrow.cancelAfterUnix,
        sequence: result.escrow.sequence,
        createTxHash: result.escrow.txHash,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (result.claim) {
      insertDevClaim({
        id: crypto.randomUUID(),
        network,
        tokenId: token.id,
        telegramUserId: String(userId),
        owner: result.claim.owner,
        issuer: result.claim.issuer,
        currencyCode: result.claim.currencyCode,
        ticker: token.ticker,
        amount: result.claim.amount,
        escrowSequence: result.claim.sequence,
        condition: result.claim.condition,
        encryptedFulfillment: encryptSecret(result.claim.fulfillment),
        cancelAfter: result.claim.cancelAfter,
        createTxHash: result.claim.txHash,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      });
    }
    forgetLaunchResume(userId, network);
    resetSession(userId, network);

    const sniper = result.sniper;
    const escrowLine = result.escrow
      ? `Dev escrow: <b>${fmtToken(result.escrow.amount)} ${esc(token.ticker)}</b> locked until ${fmtUnix(result.escrow.finishAfterUnix)}\n`
      : result.claim
        ? `Dev tokens locked for later: <b>${fmtToken(result.claim.amount)} ${esc(token.ticker)}</b> — hidden from holder lists. Open My tokens to claim them to your wallet\n`
        : token.devPercent > 0
          ? `Dev tokens claimed: <b>${fmtToken(result.devTokens)} ${esc(token.ticker)}</b> sent to your wallet\n`
          : '';
    const sniperLine = !sniper
      ? ''
      : sniper.ok
        ? `Sniper first buy: <b>${fmtXrp(sniper.buyXrp)} XRP</b>${sniper.tokens ? ` → ${fmtToken(sniper.tokens)} ${esc(token.ticker)}` : ''}\n`
        : `Sniper buy failed: ${esc(sniper.error || 'unknown error')}\n`;
    const successText =
      `<b>$${esc(token.ticker)} is live on ${NETWORK_MAP[network].label}.</b>\n\n` +
      `Name: ${esc(token.name)}\n` +
      `Issuer: <code>${token.issuer}</code>\n` +
      `Pool liquidity: <b>${fmtXrp(token.liquidityXrp)} XRP</b>\n` +
      `Dev allocation: <b>${token.devPercent}%</b> · ${fmtToken(result.devTokens)} ${esc(token.ticker)}\n` +
      `AMM trading fee: <b>${fmtPercent((token.tradingFee ?? 300) / 1000)}</b>\n` +
      escrowLine +
      `Launch fee paid: <b>${fmtXrp(token.feeXrp)} XRP</b> (${LAUNCH_FEE_PERCENT}% of LP)\n` +
      sniperLine +
      '\nThe pool is open for trading. LP is locked forever and the issuer keys are burned.';
    const keyboard = [];
    keyboard.push([btn('Edit metadata', `edit:menu:${token.id}`), btn('Launch another', 'menu:launch')]);
    if (result.claim) keyboard.push([btn('My tokens — claim dev tokens', 'menu:tokens')]);
    keyboard.push([urlBtn('Issuer on explorer', explorerAccount(network, token.issuer)), btn('Main menu', 'menu:home')]);
    await editMessage(chatId, progressMessageId, progressText(launch.ticker, network, stepIds, statuses, devMode));
    await sendMessage(chatId, successText, keyboard);

    // Post the new token to the listing group. A failed post never stops the launch.
    void postTokenListing(token, { escrowLockedTokens: Number(result.escrow?.amount ?? result.claim?.amount ?? 0) }).catch(async (error) => {
      console.error('[bot] channel listing failed:', error?.message ?? error);
      try {
        await sendMessage(
          chatId,
          `Could not post $${esc(token.ticker)} to ${esc(listingChatId())}. ` +
            `Add @${esc(botInfo?.username ?? 'Emberlaunchbot')} to the group as an admin so new tokens can be posted.`,
          [[btn('Main menu', 'menu:home')]],
        );
      } catch {
        /* ignore */
      }
    });
  } catch (error) {
    const message = error?.message ?? 'The launch did not finish.';
    console.error(`[launch] $${launch.ticker} on ${network} stopped: ${message}`);
    const txs = error instanceof ServerLaunchError ? error.txs : {};
    const txHashes = Object.entries(txs);
    const checkpoint = (error instanceof ServerLaunchError ? error.resumeCheckpoint : null) || liveCheckpoint;
    if (error instanceof ServerLaunchError && error.code === 'INSUFFICIENT_XRP' && txHashes.length === 0) {
      session.launching = false;
      saveSession(userId, session);
      await editMessage(chatId, progressMessageId, `<b>Launch paused</b>\n\n${esc(message)}`);
      await sendConfirm(chatId, userId, network, launch);
      return;
    }
    if (checkpoint?.issuerSeed) {
      rememberLaunchResume(userId, network, checkpoint);
      session.launching = false;
      saveSession(userId, session);
    } else {
      resetSession(userId, network);
    }
    const failedStep = error instanceof ServerLaunchError && error.stepId ? stepLabel(error.stepId, devMode) : null;
    await editMessage(
      chatId,
      progressMessageId,
      `<b>Launch stopped${failedStep ? ` at “${esc(failedStep)}”` : ''}.</b>\n\n${esc(message)}`,
    );
    const lines = [
      `<b>Launch stopped${failedStep ? ` at “${esc(failedStep)}”` : ''}.</b>`,
      '',
      esc(message),
    ];
    if (txHashes.length) {
      lines.push('', 'Some steps are already on-chain. Check these transactions before you try again:');
      for (const [id, hash] of txHashes) {
        lines.push(`• ${esc(stepLabel(id, devMode))}: ${explorerTx(network, hash)}`);
      }
    }
    if (checkpoint?.issuerSeed) {
      await sendMessage(chatId, lines.join('\n'), [
        [btn('Resume launch', 'launch:resume'), btn('Start new launch', 'menu:launch')],
        [btn('Main menu', 'menu:home')],
      ]);
    } else {
      await sendMessage(chatId, lines.join('\n'), [
        [btn('Start new launch', 'menu:launch'), btn('Main menu', 'menu:home')],
      ]);
    }
  }
}

async function handleResumeLaunch(chatId, userId, callbackId, messageId) {
  const session = loadSession(userId);
  const network = session.network;
  if (!session.launch) {
    await answerCallback(callbackId, 'No launch to resume.', true);
    await sendMessage(chatId, 'No launch to resume. Start a new launch.', [
      [btn('Launch token', 'menu:launch'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const state = recallLaunchResume(userId, network);
  if (!state) {
    await answerCallback(callbackId, 'Resume data expired.', true);
    await sendMessage(chatId, 'Resume data is no longer available. Start a new launch.', [
      [btn('Launch token', 'menu:launch'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  await answerCallback(callbackId, 'Resuming…');
  await handleConfirmLaunch(chatId, userId, null, messageId, state);
}

/* ---------- Edit flow ---------- */

async function showMyTokens(chatId, userId, network) {
  const wallet = getBotWallet(userId, network);
  if (!wallet) {
    await sendMessage(chatId, 'You do not have a wallet on this network yet.', [
      [btn('Create wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const tokens = listTokensByOwner(wallet.address, network);
  if (!tokens.length) {
    await sendMessage(
      chatId,
      `No tokens launched from your wallet on ${NETWORK_MAP[network].label} yet.`,
      [[btn('Launch token', 'menu:launch')], [btn('Main menu', 'menu:home')]],
    );
    return;
  }
  const claims = listDevClaimsByOwner(wallet.address, network);
  const claimByToken = new Map(claims.map((claim) => [claim.token_id, claim]));
  const lines = [`<b>Your tokens on ${NETWORK_MAP[network].label}</b>`, ''];
  const keyboard = [];
  for (const token of tokens.slice(0, 10)) {
    lines.push(`$${esc(token.ticker)} — ${esc(token.name)} · ${shortAddr(token.issuer)}`);
    keyboard.push([btn(`Edit $${token.ticker}`, `edit:menu:${token.id}`)]);
    const claim = claimByToken.get(token.id);
    if (claim?.status === 'pending') {
      lines.push(
        `   Unclaimed dev allocation: <b>${fmtToken(claim.amount)} $${esc(token.ticker)}</b>. Tap Claim to send it to your wallet.`,
      );
      keyboard.push([btn(`Claim ${fmtToken(claim.amount)} $${token.ticker}`, `devclaim:${claim.id}`)]);
    } else if (claim?.status === 'claimed') {
      lines.push('   Dev allocation claimed to your wallet.');
    }
  }
  keyboard.push([btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, lines.join('\n'), keyboard);
}

function ownsToken(userId, token) {
  const wallet = getBotWallet(userId, token.network);
  return Boolean(wallet && wallet.address === token.owner);
}

async function showEditMenu(chatId, userId, tokenId) {
  const token = getTokenById(tokenId);
  if (!token) {
    await sendMessage(chatId, 'Token not found in the Ember registry.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  if (!ownsToken(userId, token)) {
    await sendMessage(chatId, 'Only the wallet that launched this token can edit it.', [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const text =
    `<b>Edit $${esc(token.ticker)}</b>\n\n` +
    `Name: ${esc(token.name)}\n` +
    `Description: ${esc(token.description || '—')}\n` +
    `Website: ${esc(token.website || '—')}\n` +
    `X / Twitter: ${esc(token.twitter || '—')}\n` +
    `Telegram: ${esc(token.telegram || '—')}\n` +
    `Logo: ${token.logoUrl ? 'set' : 'none'}\n` +
    `Banner: ${token.bannerUrl ? 'set' : 'none'}\n\n` +
    'Ticker, supply and liquidity are fixed on-chain. Choose what to change.';
  const keyboard = [
    [btn('Name', `edit:field:${token.id}:name`), btn('Description', `edit:field:${token.id}:description`)],
    [btn('Logo', `edit:field:${token.id}:logo`), btn('Banner', `edit:field:${token.id}:banner`)],
    [btn('Website', `edit:field:${token.id}:website`), btn('X / Twitter', `edit:field:${token.id}:twitter`)],
    [btn('Telegram', `edit:field:${token.id}:telegram`)],
    [btn('Show launch wallet keys', `launchkeys:${token.id}`)],
  ];
  keyboard.push([btn('Done', 'edit:done')]);
  await sendMessage(chatId, text, keyboard);
}

async function promptEditField(chatId, userId, tokenId, field) {
  const token = getTokenById(tokenId);
  if (!token) {
    await sendMessage(chatId, 'Token not found.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  if (!ownsToken(userId, token)) {
    await sendMessage(chatId, 'Only the wallet that launched this token can edit it.', [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const allowed = ['name', 'description', 'website', 'twitter', 'telegram', 'logo', 'banner'];
  if (!allowed.includes(field)) {
    await sendMessage(chatId, 'Unknown field.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  const session = { state: 'edit', network: token.network, edit: { tokenId, field } };
  saveSession(userId, session);
  const prompts = {
    name: 'Send the new token <b>name</b> (1–40 characters).',
    description: 'Send the new <b>description</b> (up to 280 characters), or send - to clear it.',
    website: 'Send the new <b>website link</b>, or send - to clear it.',
    twitter: 'Send the new <b>X / Twitter</b> link or @handle, or send - to clear it.',
    telegram: 'Send the new <b>Telegram</b> link or @handle, or send - to clear it.',
    logo: 'Send a new <b>logo image</b> (PNG, JPG, WEBP or GIF, up to 10 MB).',
    banner: 'Send a new <b>banner image</b> (PNG, JPG, WEBP or GIF, up to 10 MB).',
  };
  await sendMessage(chatId, prompts[field], [[btn('Cancel', `edit:menu:${token.id}`)]]);
}

async function finishEdit(chatId, userId, token, field) {
  syncTokenToRegistrySafe(token, `$${token.ticker} metadata`);
  resetSession(userId, token.network);
  const keyboard = [[btn('Edit more', `edit:menu:${token.id}`), btn('My tokens', 'menu:tokens')]];
  keyboard.push([btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, `<b>Metadata updated for $${esc(token.ticker)}.</b>\n\nChanged: ${esc(field)}.`, keyboard);
}

async function handleEditText(chatId, userId, session, text) {
  const { tokenId, field } = session.edit ?? {};
  const token = getTokenById(tokenId);
  if (!token || !ownsToken(userId, token)) {
    resetSession(userId, session.network);
    await sendMessage(chatId, 'This edit is no longer available.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  const merged = {
    name: token.name,
    description: token.description,
    logoUrl: token.logoUrl,
    bannerUrl: token.bannerUrl ?? null,
    website: token.website,
    twitter: token.twitter,
    telegram: token.telegram,
  };
  if (field === 'name') {
    const name = text.trim();
    if (name.length < 1 || name.length > 40) {
      await sendMessage(chatId, 'Token name must be 1 to 40 characters. Try again.', [
        [btn('Cancel', `edit:menu:${token.id}`)],
      ]);
      return;
    }
    merged.name = name;
  } else if (field === 'description') {
    if (!isSkip(text) && text.length > 280) {
      await sendMessage(chatId, 'Description must be 280 characters or less. Try again.', [
        [btn('Cancel', `edit:menu:${token.id}`)],
      ]);
      return;
    }
    merged.description = isSkip(text) ? '' : text.trim();
  } else if (field === 'website' || field === 'twitter' || field === 'telegram') {
    if (isSkip(text)) {
      merged[field] = null;
    } else {
      try {
        merged[field] = normalizeUrl(text.trim(), {
          allowBare: field === 'twitter' ? 'https://x.com/' : field === 'telegram' ? 'https://t.me/' : null,
        });
      } catch (error) {
        await sendMessage(chatId, `${esc(error.message || 'That link is not valid.')} Try again.`, [
          [btn('Cancel', `edit:menu:${token.id}`)],
        ]);
        return;
      }
    }
  } else if (field === 'logo' || field === 'banner') {
    await sendMessage(chatId, 'Send an image (PNG, JPG, WEBP or GIF, up to 10 MB).', [
      [btn('Cancel', `edit:menu:${token.id}`)],
    ]);
    return;
  } else {
    resetSession(userId, session.network);
    await sendMessage(chatId, 'Unknown field.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  const updated = updateTokenMeta(token.network, token.issuer, merged, new Date().toISOString());
  await finishEdit(chatId, userId, updated, field);
}

async function handleEditImage(chatId, userId, session, msg) {
  const { tokenId, field } = session.edit ?? {};
  const token = getTokenById(tokenId);
  if (!token || !ownsToken(userId, token)) {
    resetSession(userId, session.network);
    await sendMessage(chatId, 'This edit is no longer available.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  const fileId = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : msg.document?.file_id;
  if (!fileId) {
    await sendMessage(chatId, 'Send an image, or tap Cancel.', [[btn('Cancel', `edit:menu:${token.id}`)]]);
    return;
  }
  try {
    const buffer = await downloadTelegramFile(fileId);
    const mime = imageMime(buffer);
    if (!mime) throw new Error('That file is not a PNG, JPG, WEBP or GIF image.');
    const id = crypto.randomUUID();
    insertAsset({ id, mime, data: buffer, telegramFileId: fileId, createdAt: new Date().toISOString() });
    const merged = {
      name: token.name,
      description: token.description,
      logoUrl: token.logoUrl,
      bannerUrl: token.bannerUrl ?? null,
      website: token.website,
      twitter: token.twitter,
      telegram: token.telegram,
    };
    if (field === 'banner') merged.bannerUrl = `/api/assets/${id}`;
    else merged.logoUrl = `/api/assets/${id}`;
    const updated = updateTokenMeta(token.network, token.issuer, merged, new Date().toISOString());
    await finishEdit(chatId, userId, updated, field === 'banner' ? 'banner' : 'logo');
  } catch (error) {
    await sendMessage(chatId, `${esc(error.message || 'Could not save that image.')} Try again.`, [
      [btn('Cancel', `edit:menu:${token.id}`)],
    ]);
  }
}

/* ---------- Fees ---------- */

async function sendFees(chatId, userId, network) {
  let info;
  try {
    info = getFeeInfo(network);
  } catch (error) {
    await sendMessage(chatId, `Fee wallet is not configured correctly: ${esc(error.message)}`, [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const totals = getFeeTotals(network);
  let feeBalance = 'unavailable';
  try {
    const state = await getAccountState(network, info.feeAddress);
    feeBalance = `${fmtDrops(state.balanceDrops)} XRP`;
  } catch {
    /* ignore */
  }
  const text =
    '<b>Launch fees</b>\n\n' +
    `Fee: <b>${info.percent}%</b> of the XRP added to the AMM pool.\n` +
    'The fee is paid on top of the pool liquidity.\n' +
    'Examples: 10 XRP pool → 1 XRP fee. 50 XRP pool → 5 XRP fee. 100 XRP pool → 10 XRP fee.\n\n' +
    `Network: <b>${NETWORK_MAP[network].label}</b>\n` +
    `Fees earned on ${NETWORK_MAP[network].label}: <b>${fmtDrops(totals.feeDrops)} XRP</b>\n` +
    `Fee wallet:\n<code>${info.feeAddress}</code>\n` +
    `Fee wallet balance: ${feeBalance}\n\n` +
    (info.custody
      ? 'This fee wallet is held by Ember. Set EMBER_FEE_ADDRESS to send fees to your own wallet.'
      : 'Fees go to the configured Ember fee wallet.');
  await sendMessage(chatId, text, [
    [btn('Refresh', 'menu:fees'), btn('Main menu', 'menu:home')],
  ]);
}

/* ---------- Sniper ---------- */

async function sendSniperKeys(chatId, userId, network) {
  let backup;
  try {
    backup = sniperWalletBackup(userId, network);
  } catch {
    await sendMessage(chatId, 'Could not read the sniper wallet keys.', [
      [btn('Sniper', 'menu:sniper'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const text =
    '<b>Sniper wallet keys</b>\n\n' +
    `Network: <b>${NETWORK_MAP[network].label}</b>\n` +
    `Address:\n<code>${esc(backup.address)}</code>\n` +
    (backup.phrase ? `12-word phrase:\n<code>${esc(backup.phrase)}</code>\n` : '') +
    `Private key:\n<code>${esc(backup.privateKey)}</code>\n\n` +
    'Anyone with the phrase or private key controls this wallet and the tokens it bought. ' +
    'Do not share them. Keep a copy offline.';
  await sendMessage(chatId, text, [[btn('Sniper', 'menu:sniper'), btn('Main menu', 'menu:home')]]);
}

async function sendSniper(chatId, userId, network) {
  const status = await sniperStatus(userId, network, getAccountBalanceDrops);
  const balance = status.exists ? `<b>${fmtDrops(status.balanceDrops)} XRP</b>` : 'not funded yet';
  const text =
    '<b>Ember sniper</b>\n\n' +
    `Status: <b>${status.enabled ? 'enabled' : 'disabled'}</b>\n` +
    `Network: <b>${NETWORK_MAP[network].label}</b>\n` +
    `Buy amount per launch: <b>${fmtXrp(status.buyXrp)} XRP</b>\n` +
    `Sniper wallet:\n<code>${status.address}</code>\n` +
    `Balance: ${balance}\n\n` +
    'This is your personal sniper wallet. It buys every token you launch in the same transaction that opens the pool, so it is the first buy. ' +
    'Send XRP to this wallet so it can buy. ' +
    'Send /sniper &lt;amount&gt; to change your buy amount. Example: /sniper 2';
  await sendMessage(chatId, text, [
    [btn('Show keys', 'sniper:keys')],
    [btn('Refresh', 'menu:sniper'), btn('Main menu', 'menu:home')],
  ]);
}

/* ---------- Trade ---------- */

async function sendTradePrompt(chatId, userId, network) {
  const session = { state: 'trade', network, trade: { stage: 'ca' } };
  saveSession(userId, session);
  await sendMessage(
    chatId,
    '<b>Trade a token</b>\n\n' +
      `Network: <b>${NETWORK_MAP[network].label}</b>\n\n` +
      'Send the token issuer address (CA) to check your position and to buy or sell.',
    [[btn('Cancel', 'trade:cancel')]],
  );
}

async function showPosition(chatId, userId, network, token, prefix = '') {
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await sendWallet(chatId, userId, network, { created: true });
    await sendMessage(chatId, 'Create and fund your wallet first, then send the CA again.', [
      [btn('Fund wallet', 'menu:fund'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const slip = resolveSlippage(token);
  let position;
  try {
    position = await tokenPosition({ network, address: walletRow.address, token });
  } catch (error) {
    await sendMessage(chatId, `Could not read the position: ${esc(error.message || 'ledger error')}`, [
      [btn('Try again', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  try {
    const lines = [
      `${prefix ? `${prefix}\n\n` : ''}<b>$${esc(token.ticker)} position</b>`,
      '',
      `Network: <b>${NETWORK_MAP[network].label}</b>`,
      `Issuer (CA):\n<code>${token.issuer}</code>`,
      `Your tokens: <b>${fmtAmount(position.tokenBalance)} ${esc(token.ticker)}</b>`,
      `Your XRP: <b>${fmtDrops(position.xrpDrops)} XRP</b>`,
    ];
    if (position.spotXrp !== null) {
      lines.push(`Pool price: <b>${fmtAmount(position.spotXrp)} XRP</b> per ${esc(token.ticker)}`);
      lines.push(`Position value: ~<b>${fmtAmount(position.estimatedXrp)} XRP</b>`);
      lines.push(`Pool: ${fmtAmount(position.poolXrp)} XRP / ${fmtToken(position.poolTokens)} ${esc(token.ticker)}`);
    } else {
      lines.push('Pool: not available');
    }
    lines.push(
      `Auto slippage: buy <b>${fmtPercent(slip.buy)}</b> · sell <b>${fmtPercent(slip.sell)}</b>`,
    );
    const tradeFeePercent = token?.source === 'external' || token?.owner === token?.issuer ? 0 : DEV_TRADE_FEE_PERCENT;
    lines.push(`Dev trade fee: <b>${fmtPercent(tradeFeePercent)}</b> per trade`);
    const keyboard = [];
    if (position.tokenBalance > 0) {
      keyboard.push([btn('Buy XRP', `trade:buy:${token.id}`), btn('Sell 25%', `trade:sell:${token.id}:25`)]);
      keyboard.push([btn('Sell 50%', `trade:sell:${token.id}:50`), btn('Sell 100%', `trade:sell:${token.id}:100`)]);
      keyboard.push([btn('Sell amount', `trade:sellcustom:${token.id}`)]);
    } else {
      keyboard.push([btn('Buy XRP', `trade:buy:${token.id}`)]);
    }
    keyboard.push([btn('Refresh', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')]);
    await sendMessage(chatId, lines.join('\n'), keyboard);
  } catch (error) {
    console.error('[bot] showPosition failed:', error);
    await sendMessage(chatId, `Could not show this token: ${esc(error?.message || 'unknown error')}`, [
      [btn('Try again', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
  }
}

function decodeCurrencyCode(code) {
  const raw = String(code ?? '').trim();
  if (/^[A-Za-z]{3}$/.test(raw)) return raw.toUpperCase();
  if (/^[0-9A-Fa-f]{40}$/.test(raw)) {
    try {
      const text = Buffer.from(raw, 'hex').toString('utf8').replace(/\u0000+$/g, '').trim();
      if (text) return text;
    } catch {
      /* fall through */
    }
    return raw.toUpperCase();
  }
  return raw;
}

function parseTokenRef(raw) {
  const value = String(raw ?? '').trim();
  const match = value.match(/^(r[1-9A-HJ-NP-Za-km-z]{24,34})(?:[:/\s]+([A-Za-z0-9]{3}|[0-9A-Fa-f]{40}))?$/);
  if (!match) return null;
  return { issuer: match[1], currencyCode: match[2] ? match[2].toUpperCase() : null };
}

async function fetchIssuerCurrencies(network, issuer) {
  const client = new Client(NETWORK_MAP[network].wss);
  await client.connect();
  try {
    const response = await client.request({ command: 'gateway_balances', account: issuer, ledger_index: 'validated' });
    const obligations = response.result?.obligations ?? {};
    return Object.keys(obligations);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

async function buildExternalToken(network, issuer, currencyCode) {
  const code = String(currencyCode).toUpperCase();
  const fullId = `ext:${network}:${issuer}:${code}`;
  const token = {
    id: fullId,
    network,
    issuer,
    owner: issuer,
    pool: '',
    name: decodeCurrencyCode(code),
    ticker: decodeCurrencyCode(code),
    description: '',
    logoUrl: null,
    bannerUrl: null,
    website: null,
    twitter: null,
    telegram: null,
    supply: '0',
    liquidityXrp: '0',
    devPercent: 0,
    poolPercent: 100,
    tradingFee: 0,
    currencyCode: code,
    lpTokenCurrency: '',
    lpTokenIssuer: '',
    txs: {},
    ammCreateHash: '',
    feePercent: 0,
    feeXrp: '0',
    feeDrops: '0',
    feeTxHash: null,
    feeAddress: null,
    source: 'external',
    telegramUserId: null,
    buySlippage: null,
    sellSlippage: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const amm = await ammSummary(network, token);
  token.liquidityXrp = String(amm.xrpDrops / 1_000_000);
  token.tradingFee = amm.tradingFee;
  token.supply = String(amm.tokenReserve);
  const alias = getOrCreateExternalAlias(fullId);
  token.id = alias;
  return token;
}

function getOrCreateExternalAlias(fullId) {
  const existing = getExternalTokenAlias(fullId);
  if (existing) return existing;
  let alias;
  do {
    alias = `x${crypto.randomBytes(6).toString('hex')}`;
  } while (getExternalTokenId(alias));
  saveExternalTokenAlias(alias, fullId);
  return alias;
}

async function resolveToken(id) {
  const token = getTokenById(id);
  if (token) return token;
  let fullId = id;
  if (typeof id === 'string' && !id.startsWith('ext:')) {
    const mapped = getExternalTokenId(id);
    if (mapped) fullId = mapped;
  }
  if (typeof fullId !== 'string' || !fullId.startsWith('ext:')) return null;
  const parts = fullId.split(':');
  const currencyCode = parts.pop();
  const issuer = parts.slice(2).join(':');
  const net = parts[1];
  if (!isNetwork(net) || !isAddress(issuer) || !currencyCode) return null;
  try {
    return await buildExternalToken(net, issuer, currencyCode);
  } catch {
    return null;
  }
}

async function handleTokenAddress(chatId, userId, network, raw) {
  const ref = parseTokenRef(raw);
  if (!ref || !isAddress(ref.issuer)) {
    await sendMessage(
      chatId,
      'Send a valid issuer address (CA). You can also send issuer:currency, for example <code>r...:USD</code>.',
      [[btn('Cancel', 'trade:cancel')]],
    );
    return;
  }
  resetSession(userId, network);
  try {
    const launched = getToken(network, ref.issuer);
    if (launched && (!ref.currencyCode || ref.currencyCode === launched.currencyCode)) {
      await showPosition(chatId, userId, network, launched);
      return;
    }
    if (ref.currencyCode) {
      let token;
      try {
        token = await buildExternalToken(network, ref.issuer, ref.currencyCode);
      } catch (error) {
        await sendMessage(
          chatId,
          `Could not trade this token: ${esc(error?.message || 'no XRP pool found')}`,
          [[btn('Try another CA', 'trade:ca'), btn('Main menu', 'menu:home')]],
        );
        return;
      }
      await showPosition(chatId, userId, network, token);
      return;
    }
    let currencies = [];
    try {
      currencies = await fetchIssuerCurrencies(network, ref.issuer);
    } catch (error) {
      await sendMessage(
        chatId,
        `Could not read tokens for this issuer: ${esc(error?.message || 'ledger error')}`,
        [[btn('Try another CA', 'trade:ca'), btn('Main menu', 'menu:home')]],
      );
      return;
    }
    if (!currencies.length) {
      await sendMessage(
        chatId,
        `No tokens found for <code>${esc(ref.issuer)}</code> on ${NETWORK_MAP[network].label}.`,
        [[btn('Try another CA', 'trade:ca'), btn('Main menu', 'menu:home')]],
      );
      return;
    }
    if (currencies.length === 1) {
      let token;
      try {
        token = await buildExternalToken(network, ref.issuer, currencies[0]);
      } catch (error) {
        await sendMessage(
          chatId,
          `Could not trade this token: ${esc(error?.message || 'no XRP pool found')}`,
          [[btn('Try another CA', 'trade:ca'), btn('Main menu', 'menu:home')]],
        );
        return;
      }
      await showPosition(chatId, userId, network, token);
      return;
    }
    const lines = ['This issuer has more than one token. Send one of these:', ''];
    for (const code of currencies) {
      lines.push(`<code>${esc(ref.issuer)}:${esc(code)}</code>  (${esc(decodeCurrencyCode(code))})`);
    }
    await sendMessage(chatId, lines.join('\n'), [[btn('Cancel', 'trade:cancel')]]);
  } catch (error) {
    console.error('[bot] handleTokenAddress failed:', error);
    await sendMessage(
      chatId,
      `Could not trade this token: ${esc(error?.message || 'unknown error')}`,
      [[btn('Try another CA', 'trade:ca'), btn('Main menu', 'menu:home')]],
    );
  }
}

async function promptBuy(chatId, userId, network, token) {
  const session = { state: 'trade', network, trade: { stage: 'buy', tokenId: token.id } };
  saveSession(userId, session);
  const slip = resolveSlippage(token);
  await sendMessage(
    chatId,
    `<b>Buy $${esc(token.ticker)}</b>\n\n` +
      `Send the XRP amount to spend. Min ${MIN_BUY_XRP} XRP, max ${fmtXrp(MAX_BUY_XRP)} XRP.\n` +
      `Slippage: <b>${fmtPercent(slip.buy)}</b> (set for this token).`,
    [
      [btn('0.5 XRP', `trade:buyq:${token.id}:0.5`), btn('1 XRP', `trade:buyq:${token.id}:1`)],
      [btn('5 XRP', `trade:buyq:${token.id}:5`), btn('10 XRP', `trade:buyq:${token.id}:10`)],
      [btn('Cancel', 'trade:cancel')],
    ],
  );
}

async function promptSellCustom(chatId, userId, network, token) {
  const session = { state: 'trade', network, trade: { stage: 'sell', tokenId: token.id } };
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `<b>Sell $${esc(token.ticker)}</b>\n\n` +
      'Send the token amount to sell, or send <code>all</code> to sell your full balance.',
    [[btn('Cancel', 'trade:cancel')]],
  );
}

async function executeBuy(chatId, userId, network, token, rawAmount) {
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await sendMessage(chatId, 'You do not have a wallet on this network yet.', [
      [btn('Create wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const amount = String(rawAmount ?? '').trim().replace(/,/g, '');
  const xrp = Number(amount);
  if (
    !/^\d{1,10}(\.\d{1,6})?$/.test(amount) ||
    !Number.isFinite(xrp) ||
    xrp < Number(MIN_BUY_XRP) ||
    xrp > Number(MAX_BUY_XRP)
  ) {
    await sendMessage(chatId, `Send an XRP amount from ${MIN_BUY_XRP} to ${fmtXrp(MAX_BUY_XRP)} XRP.`, [
      [btn('Cancel', 'trade:cancel')],
    ]);
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await promptUnlock(chatId, userId, network, { then: 'buy', tokenId: token.id, amount });
    return;
  }
  resetSession(userId, network);
  await sendMessage(chatId, `Buying $${esc(token.ticker)} with <b>${fmtXrp(amount)} XRP</b>…`);
  try {
    const result = await buyToken({ network, wallet, token, xrpAmount: amount, traderTelegramUserId: String(userId) });
    const hasDevFee = result.devFeeDrops && result.devFeeDrops !== '0';
    const devFeeLine = !hasDevFee
      ? ''
      : result.devFeeError
        ? `Dev fee (${fmtPercent(result.devFeePercent)}): ${fmtDrops(result.devFeeDrops)} XRP could not be sent: ${esc(result.devFeeError)}\n`
        : `Dev fee (${fmtPercent(result.devFeePercent)}): <b>${fmtDrops(result.devFeeDrops)} XRP</b> to the dev wallet\n`;
    const text =
      `<b>Bought $${esc(token.ticker)}</b>\n\n` +
      `Spent: <b>${fmtXrp(result.xrpSpent)} XRP</b>\n` +
      (hasDevFee ? `Trade amount: ${fmtXrp(result.tradeXrp)} XRP\n` : '') +
      devFeeLine +
      `Received: <b>${fmtAmount(result.tokensReceived)} ${esc(token.ticker)}</b>\n` +
      `Min received (slippage ${fmtPercent(result.slippage)}): ${fmtAmount(result.minTokens)} ${esc(token.ticker)}\n` +
      `Your ${esc(token.ticker)}: <b>${fmtAmount(result.tokenBalance)}</b>\n` +
      `Your XRP: <b>${fmtDrops(result.xrpBalanceDrops)} XRP</b>\n\n` +
      `Tx: ${explorerTx(network, result.txHash)}`;
    await sendMessage(chatId, text, [
      [btn('Position', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
  } catch (error) {
    await sendMessage(chatId, `Buy failed: ${esc(error.message || 'unknown error')}`, [
      [btn('Try again', `trade:buy:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
  }
}

async function executeSell(chatId, userId, network, token, amount) {
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await sendMessage(chatId, 'You do not have a wallet on this network yet.', [
      [btn('Create wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await promptUnlock(chatId, userId, network, { then: 'sell', tokenId: token.id, amount: String(amount) });
    return;
  }
  resetSession(userId, network);
  await sendMessage(chatId, `Selling $${esc(token.ticker)}…`);
  try {
    const result = await sellToken({ network, wallet, token, amount, traderTelegramUserId: String(userId) });
    const hasDevFee = result.devFeeDrops && result.devFeeDrops !== '0';
    const devFeeLine = !hasDevFee
      ? ''
      : result.devFeeError
        ? `Dev fee (${fmtPercent(result.devFeePercent)}): ${fmtDrops(result.devFeeDrops)} XRP could not be sent: ${esc(result.devFeeError)}\n`
        : `Dev fee (${fmtPercent(result.devFeePercent)}): <b>${fmtDrops(result.devFeeDrops)} XRP</b> to the dev wallet\n`;
    const text =
      `<b>Sold $${esc(token.ticker)}</b>\n\n` +
      `Sold: <b>${fmtAmount(result.soldTokens)} ${esc(token.ticker)}</b>\n` +
      (hasDevFee ? `Gross received: ${fmtDrops(result.grossXrpDrops)} XRP\n` : '') +
      devFeeLine +
      `Received: <b>${fmtDrops(result.xrpReceivedDrops)} XRP</b>\n` +
      `Min received (slippage ${fmtPercent(result.slippage)}): ${fmtDrops(result.minXrpDrops)} XRP\n` +
      `Your ${esc(token.ticker)}: <b>${fmtAmount(result.tokenBalance)}</b>\n` +
      `Your XRP: <b>${fmtDrops(result.xrpBalanceDrops)} XRP</b>\n\n` +
      `Tx: ${explorerTx(network, result.txHash)}`;
    await sendMessage(chatId, text, [
      [btn('Position', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
  } catch (error) {
    await sendMessage(chatId, `Sell failed: ${esc(error.message || 'unknown error')}`, [
      [btn('Position', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
  }
}

async function sellByPercent(chatId, userId, network, token, percent) {
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    await executeSell(chatId, userId, network, token, 'all');
    return;
  }
  if (percent >= 100) {
    await executeSell(chatId, userId, network, token, 'all');
    return;
  }
  let position;
  try {
    position = await tokenPosition({ network, address: walletRow.address, token });
  } catch (error) {
    await sendMessage(chatId, `Could not read your position: ${esc(error.message || 'ledger error')}`, [
      [btn('Try again', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  if (position.tokenBalance <= 0) {
    await sendMessage(chatId, `You do not hold any ${esc(token.ticker)}.`, [
      [btn('Position', `trade:pos:${token.id}`), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  await executeSell(chatId, userId, network, token, String(position.tokenBalance * (percent / 100)));
}

async function handleTradeText(chatId, userId, session, text) {
  const trade = session.trade ?? {};
  const network = session.network;
  const token = trade.tokenId ? await resolveToken(trade.tokenId) : null;
  if (trade.stage === 'ca' || !trade.stage) {
    if (isAddress(String(text).trim())) {
      await handleTokenAddress(chatId, userId, network, text);
      return;
    }
    await sendMessage(chatId, 'Send the token issuer address (CA), or send /cancel.', [
      [btn('Cancel', 'trade:cancel')],
    ]);
    return;
  }
  if (!token) {
    resetSession(userId, network);
    await sendMessage(chatId, 'This token is no longer in the Ember list.', [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  if (trade.stage === 'buy') {
    await executeBuy(chatId, userId, network, token, text);
    return;
  }
  if (trade.stage === 'sell') {
    const raw = String(text).trim();
    if (/^all$/i.test(raw)) {
      await executeSell(chatId, userId, network, token, 'all');
      return;
    }
    const parsed = parseTokenAmount(raw);
    if (!parsed) {
      await sendMessage(chatId, 'Send a positive token amount (for example 1000), or all.', [
        [btn('Cancel', 'trade:cancel')],
      ]);
      return;
    }
    await executeSell(chatId, userId, network, token, parsed.raw);
    return;
  }
  await sendMessage(chatId, 'Send the CA, or send /cancel.', [[btn('Cancel', 'trade:cancel')]]);
}

/* ---------- Developer earnings ---------- */

async function sendEarnings(chatId, userId, network) {
  const wallet = getBotWallet(userId, network);
  if (!wallet) {
    await sendMessage(chatId, 'You do not have a wallet on this network yet.', [
      [btn('Create wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const rows = listDevEarningsByOwner(wallet.address, network);
  if (!rows.length) {
    await sendMessage(
      chatId,
      `<b>Developer earnings</b>\n\n` +
        `No earnings on ${NETWORK_MAP[network].label} yet.\n\n` +
        `You earn <b>${fmtPercent(DEV_TRADE_FEE_PERCENT)}</b> of every trade on your token made in the bot or on the website. ` +
        'The fee is paid to your wallet with each trade.',
      [[btn('Main menu', 'menu:home')]],
    );
    return;
  }
  const byToken = new Map();
  let total = 0n;
  for (const row of rows) {
    const fee = BigInt(row.fee_drops || '0');
    total += fee;
    const key = row.issuer ?? row.ticker ?? 'unknown';
    const entry = byToken.get(key) ?? { ticker: row.ticker ?? '', fee: 0n, count: 0 };
    entry.fee += fee;
    entry.count += 1;
    byToken.set(key, entry);
  }
  const lines = [
    `<b>Developer earnings on ${NETWORK_MAP[network].label}</b>`,
    '',
    `Total: <b>${fmtDrops(total)} XRP</b>`,
    '',
  ];
  const sorted = [...byToken.values()].sort((a, b) => (b.fee > a.fee ? 1 : b.fee < a.fee ? -1 : 0));
  for (const entry of sorted.slice(0, 10)) {
    lines.push(
      `$${esc(entry.ticker)} — <b>${fmtDrops(entry.fee)} XRP</b> from ${entry.count} trade${entry.count === 1 ? '' : 's'}`,
    );
  }
  lines.push('', `Rate: ${fmtPercent(DEV_TRADE_FEE_PERCENT)} of every bot and website trade, paid to your wallet with each trade.`);
  await sendMessage(chatId, lines.join('\n'), [
    [btn('Refresh', 'menu:earnings'), btn('Main menu', 'menu:home')],
  ]);
}

/* ---------- Dev escrows ---------- */

function fmtEscrowStart(row) {
  if (row.begin_at) return fmtUnix(row.begin_at);
  const ms = Date.parse(row.created_at ?? '');
  return Number.isFinite(ms) ? fmtUnix(Math.floor(ms / 1000)) : '—';
}

async function sendEscrows(chatId, userId, network) {
  const rows = listDevEscrowsByUser(userId, network);
  if (!rows.length) {
    await sendMessage(
      chatId,
      `<b>Your escrows on ${NETWORK_MAP[network].label}</b>\n\n` +
        'No escrows yet. Escrow any token in your bot wallet and claim it back when the escrow ends.',
      [[btn('New escrow', 'escrow:new')], [btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')]],
    );
    return;
  }
  const nowUnix = Math.floor(Date.now() / 1000);
  const lines = [`<b>Your escrows on ${NETWORK_MAP[network].label}</b>`, ''];
  const keyboard = [];
  for (const row of rows.slice(0, 8)) {
    const status =
      row.status === 'pending'
        ? nowUnix >= Number(row.finish_after)
          ? 'ready to claim'
          : `locked until ${fmtUnix(row.finish_after)}`
        : String(row.status);
    lines.push(
      `$${esc(row.ticker ?? '')} — ${fmtToken(row.amount)} tokens\n` +
        `Begin: ${fmtEscrowStart(row)} · End: ${fmtUnix(row.finish_after)} · ${esc(status)}`,
    );
    if (row.finish_tx_hash) lines.push(`Claim tx: ${explorerTx(network, row.finish_tx_hash)}`);
    if (row.status === 'pending' && nowUnix >= Number(row.finish_after)) {
      keyboard.push([btn(`Claim $${row.ticker ?? 'tokens'}`, `escrow:release:${row.id}`)]);
    }
    lines.push('');
  }
  keyboard.unshift([btn('New escrow', 'escrow:new')]);
  keyboard.push([btn('Refresh', 'menu:escrow'), btn('Main menu', 'menu:home')]);
  await sendMessage(chatId, lines.join('\n'), keyboard);
}

async function startNewEscrow(chatId, userId, network) {
  const wallet = getBotWallet(userId, network);
  if (!wallet) {
    await sendMessage(chatId, 'Create a wallet first. Then you can escrow tokens from it.', [
      [btn('Create wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  let lines = [];
  try {
    const result = await rpc(network, 'account_lines', [
      { account: wallet.address, ledger_index: 'validated' },
    ]);
    lines = (result.lines ?? []).filter((line) => Number(line.balance) > 0);
  } catch (error) {
    if (error.rpcCode !== 'actNotFound') {
      await sendMessage(chatId, 'Could not read your tokens from the XRP Ledger right now. Try again.', [
        [btn('Try again', 'escrow:new'), btn('Main menu', 'menu:home')],
      ]);
      return;
    }
  }
  if (!lines.length) {
    await sendMessage(chatId, 'You have no tokens in your bot wallet on this network. Buy or receive a token first.', [
      [btn('Trade', 'menu:trade'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const uniqueIssuers = [...new Set(lines.slice(0, 8).map((line) => line.account))];
  const lockable = new Map(
    await Promise.all(
      uniqueIssuers.map(async (issuer) => [issuer, await issuerAllowsTokenEscrow({ network, issuer })]),
    ),
  );
  const holdings = lines.slice(0, 8).map((line) => {
    const token = getToken(network, line.account);
    const match = token && token.currencyCode === line.currency ? token : null;
    let ticker = line.currency;
    if (match) ticker = match.ticker;
    else if (/^[0-9A-Fa-f]{40}$/.test(line.currency)) {
      const raw = Buffer.from(line.currency, 'hex').toString('utf8').replace(/\0+$/g, '');
      if (/^[\x20-\x7e]+$/.test(raw)) ticker = raw.toUpperCase();
    }
    return {
      issuer: line.account,
      currencyCode: line.currency,
      ticker,
      balance: String(line.balance),
      tokenId: match?.id ?? null,
      lockable: lockable.get(line.account) !== false,
    };
  });
  const lockableHoldings = holdings.filter((item) => item.lockable);
  const oldHoldings = holdings.filter((item) => !item.lockable);
  if (!lockableHoldings.length) {
    await sendMessage(
      chatId,
      '<b>No token can use escrow yet</b>\n\n' +
        'Your old tokens cannot use escrow. Their issuer did not turn on Allow Trust Line Locking. ' +
        'Only new Ember tokens can use escrow.' +
        (oldHoldings.length
          ? `\n\nOld tokens: ${oldHoldings.map((item) => `$${esc(item.ticker)}`).join(', ')}`
          : ''),
      [[btn('Trade', 'menu:trade'), btn('Main menu', 'menu:home')]],
    );
    return;
  }
  saveSession(userId, { state: 'escrow', network, escrow: { stage: 'pick', holdings } });
  const keyboard = holdings.flatMap((item, index) =>
    item.lockable ? [[btn(`$${item.ticker} — ${fmtToken(item.balance)}`, `escrow:tok:${index}`)]] : [],
  );
  keyboard.push([btn('Cancel', 'escrow:cancel')]);
  const oldNote = oldHoldings.length
    ? '\n\n<b>Old tokens cannot use escrow:</b>\n' +
      oldHoldings
        .map((item) => `$${esc(item.ticker)} — issuer did not turn on Allow Trust Line Locking.`)
        .join('\n')
    : '';
  await sendMessage(
    chatId,
    '<b>New escrow — choose a token</b>\n\n' +
      `Wallet: <code>${wallet.address}</code>\n\n` +
      'Choose a token from your wallet to lock in escrow. Only you can claim it back, and only after the end date.' +
      oldNote,
    keyboard,
  );
}

async function promptEscrowAmount(chatId, userId, session, index) {
  const escrow = session.escrow;
  const item = escrow?.holdings?.[index];
  if (!item) {
    await sendEscrows(chatId, userId, session.network);
    return;
  }
  if (!item.lockable) {
    await sendMessage(chatId, `$${esc(item.ticker)}: ${esc(TOKEN_ESCROW_FLAG_MESSAGE)}`, [
      [btn('Choose another token', 'escrow:new'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  escrow.selected = item;
  escrow.stage = 'amount';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    `<b>Escrow $${esc(item.ticker)}</b>\n\n` +
      `Available: <b>${fmtToken(item.balance)} ${esc(item.ticker)}</b>\n\n` +
      'Send the amount of tokens to lock in escrow.',
    [[btn('All tokens', `escrow:all`)], [btn('Cancel', 'escrow:cancel')]],
  );
}

async function promptEscrowEnd(chatId, userId, session) {
  session.escrow.stage = 'end';
  saveSession(userId, session);
  const item = session.escrow.selected;
  await sendMessage(
    chatId,
    `<b>Choose the escrow end date</b>\n\n` +
      `Token: <b>${fmtToken(session.escrow.amount)} ${esc(item.ticker)}</b>\n` +
      `Begin: <b>${fmtUnix(Math.floor(Date.now() / 1000))}</b> (now, when you sign)\n\n` +
      'The tokens lock as soon as you sign. You can claim them back after the end date.\n' +
      'Tap a time below, or choose a custom end time in UTC.',
    [
      [btn('1 day', 'escrow:end:1'), btn('7 days', 'escrow:end:7')],
      [btn('30 days', 'escrow:end:30'), btn('Custom end', 'escrow:end:custom')],
      [btn('Cancel', 'escrow:cancel')],
    ],
  );
}

async function confirmNewEscrow(chatId, userId, network, session) {
  const escrow = session.escrow;
  const item = escrow.selected;
  escrow.stage = 'confirm';
  saveSession(userId, session);
  await sendMessage(
    chatId,
    '<b>Confirm escrow</b>\n\n' +
      `Token: $${esc(item.ticker)}\n` +
      `Amount: <b>${fmtToken(escrow.amount)}</b>\n` +
      `Begin date: <b>${fmtUnix(Math.floor(Date.now() / 1000))}</b>\n` +
      `End date: <b>${fmtUnix(Math.floor(Date.parse(escrow.finishAfter) / 1000))}</b>\n\n` +
      'The tokens lock on-chain now. After the end date, open Escrows and tap Claim to return them to your wallet.',
    [
      [btn('Lock tokens in escrow', 'escrow:confirm')],
      [btn('Cancel', 'escrow:cancel')],
    ],
  );
}

async function handleEscrowText(chatId, userId, network, session, text) {
  const escrow = session.escrow ?? {};
  const item = escrow.selected;
  if (!item) {
    await sendMessage(chatId, 'Send /escrow to start again.', [btn('Escrows', 'menu:escrow')]);
    return;
  }
  if (escrow.stage === 'amount') {
    const parsed = parseTokenAmount(text);
    if (!parsed || parsed.value > Number(item.balance)) {
      await sendMessage(
        chatId,
        `Send an amount from 0.000001 to ${fmtToken(item.balance)} ${esc(item.ticker)}.`,
        [[btn('All tokens', 'escrow:all')], [btn('Cancel', 'escrow:cancel')]],
      );
      return;
    }
    escrow.amount = parsed.raw;
    await promptEscrowEnd(chatId, userId, session);
    return;
  }
  if (escrow.stage === 'endTime') {
    let iso = parseReleaseTime(text);
    if (!iso && /^\d{4}-\d{2}-\d{2}$/.test(String(text).trim())) {
      iso = parseReleaseTime(`${String(text).trim()} 23:59`);
    }
    if (!iso) {
      const example = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
      await sendMessage(
        chatId,
        'Send a future end date in UTC as <code>YYYY-MM-DD HH:MM</code> or <code>YYYY-MM-DD</code>.\n' +
          `Example: <code>${example}</code>`,
        [[btn('Cancel', 'escrow:cancel')]],
      );
      return;
    }
    escrow.finishAfter = iso;
    await confirmNewEscrow(chatId, userId, network, session);
    return;
  }
  if (escrow.stage === 'confirm') {
    await sendMessage(chatId, 'Use the confirm button, or tap Cancel.', [
      [btn('Lock tokens in escrow', 'escrow:confirm')],
      [btn('Cancel', 'escrow:cancel')],
    ]);
    return;
  }
  await sendEscrows(chatId, userId, network);
}

async function applyEscrowEnd(chatId, userId, network, session, value) {
  if (value === 'custom') {
    session.escrow.stage = 'endTime';
    saveSession(userId, session);
    const example = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    await sendMessage(
      chatId,
      'Send the escrow <b>end date</b> in UTC. Use <code>YYYY-MM-DD HH:MM</code> or <code>YYYY-MM-DD</code>.\n' +
        `Example: <code>${example}</code>`,
      [[btn('Cancel', 'escrow:cancel')]],
    );
    return;
  }
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    await sendMessage(chatId, 'Choose an end date with the buttons, or send /cancel.', [
      [btn('Cancel', 'escrow:cancel')],
    ]);
    return;
  }
  session.escrow.finishAfter = new Date(Date.now() + days * 86400 * 1000).toISOString();
  await confirmNewEscrow(chatId, userId, network, session);
}

async function executeNewEscrow(chatId, userId, network, callbackId = null) {
  const session = loadSession(userId);
  const escrow = session.escrow;
  if (session.state !== 'escrow' || escrow?.stage !== 'confirm' || !escrow.selected || !escrow.finishAfter) {
    if (callbackId) await answerCallback(callbackId, 'This escrow is no longer active. Start again.', true);
    else await sendMessage(chatId, 'This escrow is no longer active. Send /escrow to start again.', [[btn('Escrows', 'menu:escrow')]]);
    return;
  }
  const walletRow = getBotWallet(userId, network);
  if (!walletRow) {
    resetSession(userId, network);
    await sendMessage(chatId, 'Create a wallet first.', [[btn('Create wallet', 'menu:wallet')]]);
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    if (callbackId) await answerCallback(callbackId, 'Unlock your wallet first.');
    await promptUnlock(chatId, userId, network, { then: 'newescrow', escrow });
    return;
  }
  if (callbackId) await answerCallback(callbackId, 'Locking tokens…');
  const item = escrow.selected;
  const beginUnix = Math.floor(Date.now() / 1000);
  const finishUnix = Math.floor(Date.parse(escrow.finishAfter) / 1000);
  const cancelUnix = finishUnix + ESCROW_CANCEL_WINDOW_SECONDS;
  try {
    const sent = await createTokenEscrow({
      network,
      wallet,
      destination: wallet.address,
      issuer: item.issuer,
      currencyCode: item.currencyCode,
      amount: escrow.amount,
      finishAfterUnix: finishUnix,
      cancelAfterUnix: cancelUnix,
    });
    const now = new Date().toISOString();
    insertDevEscrow({
      id: crypto.randomUUID(),
      network,
      tokenId: item.tokenId ?? getToken(network, item.issuer)?.id ?? null,
      telegramUserId: String(userId),
      owner: wallet.address,
      issuer: item.issuer,
      currencyCode: item.currencyCode,
      ticker: item.ticker,
      amount: escrow.amount,
      finishAfter: finishUnix,
      cancelAfter: cancelUnix,
      beginAt: beginUnix,
      sequence: sent.sequence,
      createTxHash: sent.hash,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });
    resetSession(userId, network);
    await sendMessage(
      chatId,
      '<b>Tokens locked in escrow</b>\n\n' +
        `${fmtToken(escrow.amount)} $${esc(item.ticker)} are in escrow on ${NETWORK_MAP[network].label}.\n` +
        `Begin date: <b>${fmtUnix(beginUnix)}</b>\n` +
        `End date: <b>${fmtUnix(finishUnix)}</b>\n\n` +
        'Open Escrows after the end date and tap Claim to return the tokens to your wallet.\n\n' +
        `Tx: ${explorerTx(network, sent.hash)}`,
      [[btn('View escrows', 'menu:escrow')], [btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')]],
    );
  } catch (error) {
    const raw = error?.message ?? 'Escrow failed.';
    const message = /tecNO_PERMISSION/.test(raw) ? TOKEN_ESCROW_FLAG_MESSAGE : raw;
    console.error('[bot] new escrow failed:', raw);
    await sendMessage(chatId, `Could not lock the tokens: ${esc(message)}`, [
      [btn('Try again', 'escrow:confirm'), btn('Cancel', 'escrow:cancel')],
    ]);
  }
}

let escrowWatching = false;

async function finishEscrowFor(escrow, wallet) {
  const hash = await finishTokenEscrow({
    network: escrow.network,
    wallet,
    owner: escrow.owner,
    sequence: escrow.sequence,
  });
  updateDevEscrow(
    escrow.id,
    { status: 'finished', finishTxHash: hash, error: null },
    new Date().toISOString(),
  );
  const chatId = Number(escrow.telegram_user_id);
  if (Number.isFinite(chatId)) {
    await sendMessage(
      chatId,
      `<b>Escrow released</b>\n\n` +
        `${fmtToken(escrow.amount)} ${esc(escrow.ticker ?? 'tokens')} moved to your wallet on ` +
        `${NETWORK_MAP[escrow.network]?.label ?? escrow.network}.\n\n` +
        `Tx: ${explorerTx(escrow.network, hash)}`,
      [[btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')]],
    );
  }
  return hash;
}

async function releaseEscrowById(chatId, userId, escrowId) {
  const escrow = getDevEscrow(escrowId);
  if (!escrow || String(escrow.telegram_user_id) !== String(userId)) {
    await sendMessage(chatId, 'Escrow not found.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  if (escrow.status !== 'pending') {
    await sendMessage(chatId, `This escrow is already ${esc(escrow.status)}.`, [
      [btn('Escrows', 'menu:escrow'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const nowUnix = Math.floor(Date.now() / 1000);
  if (nowUnix < Number(escrow.finish_after) + 4) {
    await sendMessage(chatId, `This escrow can be released after ${fmtUnix(escrow.finish_after)}.`, [
      [btn('Escrows', 'menu:escrow'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const walletRow = getBotWallet(userId, escrow.network);
  if (!walletRow) {
    await sendMessage(chatId, 'This wallet is not on this network.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await promptUnlock(chatId, userId, escrow.network, { then: 'escrow', escrowId });
    return;
  }
  try {
    await finishEscrowFor(escrow, wallet);
  } catch (error) {
    const message = error?.message ?? 'Escrow release failed.';
    await sendMessage(chatId, `Escrow release failed: ${esc(message)}`, [
      [btn('Try again', `escrow:release:${escrow.id}`), btn('Main menu', 'menu:home')],
    ]);
  }
}

async function checkPendingEscrows() {
  if (escrowWatching) return;
  escrowWatching = true;
  try {
    const nowUnix = Math.floor(Date.now() / 1000);
    const pending = listPendingDevEscrows();
    for (const escrow of pending) {
      if (!escrow.telegram_user_id) continue;
      if (nowUnix < Number(escrow.finish_after) + 4) continue;
      try {
        const walletRow = getBotWallet(escrow.telegram_user_id, escrow.network);
        if (!walletRow) continue;
        const wallet = walletFromRow(walletRow);
        if (!wallet) {
          // The key is not on the server. Ask the user once to unlock it.
          if (!escrow.notified_at) {
            updateDevEscrow(escrow.id, { notifiedAt: new Date().toISOString() }, new Date().toISOString());
            const chatId = Number(escrow.telegram_user_id);
            if (Number.isFinite(chatId)) {
              await sendMessage(
                chatId,
                `<b>Your escrow is ready to release</b>\n\n` +
                  `${fmtToken(escrow.amount)} ${esc(escrow.ticker ?? 'tokens')} are in escrow on ` +
                  `${NETWORK_MAP[escrow.network]?.label ?? escrow.network}.\n\n` +
                  hasPassword(walletRow)
                    ? 'Tap Release escrow and enter your password to move the tokens to your wallet.'
                    : 'The bot does not keep your wallet key in memory now. Tap Release escrow and send your key to move the tokens to your wallet.',
                [[btn('Release escrow', `escrow:release:${escrow.id}`)], [btn('Main menu', 'menu:home')]],
              );
            }
          }
          continue;
        }
        await finishEscrowFor(escrow, wallet);
      } catch (error) {
        const message = error?.message ?? 'Escrow release failed.';
        console.error(`[bot] escrow finish failed (${escrow.id}):`, message);
        if (/tecNO_ESCROW|tecNO_TARGET|tecNO_PERMISSION|tecBAD_SEQUENCE|tecNO_ENTRY/i.test(message)) {
          updateDevEscrow(
            escrow.id,
            { status: 'failed', error: message },
            new Date().toISOString(),
          );
        } else {
          updateDevEscrow(escrow.id, { error: message }, new Date().toISOString());
        }
      }
    }
  } catch (error) {
    console.error('[bot] escrow watcher error:', error?.message ?? error);
  } finally {
    escrowWatching = false;
  }
}

/* ---------- Dev claim-later ---------- */

async function submitWalletTx(client, wallet, tx) {
  const prepared = await client.autofill({ ...tx, Account: wallet.address });
  if (prepared.Fee != null) prepared.Fee = String(Math.ceil(Number(prepared.Fee) * 2));
  if (prepared.LastLedgerSequence != null) prepared.LastLedgerSequence = Number(prepared.LastLedgerSequence) + 20;
  const signed = wallet.sign(prepared);
  const response = await client.submitAndWait(signed.tx_blob, { failHard: true });
  const code = response.result?.meta?.TransactionResult ?? response.result?.engine_result;
  if (code !== 'tesSUCCESS') {
    const detail = response.result?.engine_result_message ?? '';
    throw new Error(`Transaction failed on-ledger with ${code ?? 'an unknown error'}${detail ? `: ${detail}` : ''}.`);
  }
  return response.result?.hash ?? signed.hash;
}

/** Release the dev tokens from the claim-later escrow into the creator wallet. */
async function claimDevAllocation(chatId, userId, claimId) {
  const claim = getDevClaim(claimId);
  if (!claim || String(claim.telegram_user_id) !== String(userId)) {
    await sendMessage(chatId, 'Dev claim not found.', [[btn('My tokens', 'menu:tokens'), btn('Main menu', 'menu:home')]]);
    return;
  }
  const claimNetwork = claim.network;
  if (claim.status !== 'pending') {
    await sendMessage(chatId, `This dev allocation is already ${esc(claim.status)}.`, [
      [btn('My tokens', 'menu:tokens'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const walletRow = getBotWallet(userId, claimNetwork);
  if (!walletRow || walletRow.address !== claim.owner) {
    await sendMessage(chatId, 'This claim belongs to your old wallet. Import that wallet again to claim it.', [
      [btn('My tokens', 'menu:tokens'), btn('Main menu', 'menu:home')],
    ]);
    return;
  }
  const wallet = walletFromRow(walletRow);
  if (!wallet) {
    await promptUnlock(chatId, userId, claimNetwork, { then: 'devclaim', claimId });
    return;
  }
  let fulfillment;
  try {
    fulfillment = decryptSecret(claim.encrypted_fulfillment);
  } catch {
    await sendMessage(chatId, 'The claim key could not be read from the server.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  if (!fulfillment || !claim.escrow_condition || !claim.escrow_sequence) {
    await sendMessage(chatId, 'The claim data is incomplete. Contact support.', [[btn('Main menu', 'menu:home')]]);
    return;
  }
  const label = NETWORK_MAP[claimNetwork]?.label ?? claimNetwork;
  await sendMessage(chatId, `Claiming ${fmtToken(claim.amount)} $${esc(claim.ticker ?? 'tokens')} on ${label}…`);
  const client = new Client(NETWORK_MAP[claimNetwork].wss);
  try {
    const reserves = await getLaunchReserves(claimNetwork);
    const ownerInfo = await rpc(claimNetwork, 'account_info', [
      { account: claim.owner, ledger_index: 'validated' },
    ]).catch(() => null);
    if (!ownerInfo) throw new Error('Your wallet has no XRP on this network yet.');
    const balance = BigInt(ownerInfo.account_data?.Balance ?? '0');
    const ownerCount = BigInt(ownerInfo.account_data?.OwnerCount ?? 0);
    const accountLines = await rpc(claimNetwork, 'account_lines', [
      { account: claim.owner, ledger_index: 'validated' },
    ]).catch(() => ({ lines: [] }));
    const hasLine = (accountLines.lines ?? []).some(
      (line) => line.currency === claim.currency_code && line.account === claim.issuer,
    );
    if (!hasLine) {
      const needed = reserves.baseDrops + (ownerCount + 1n) * reserves.incDrops + 100_000n;
      if (balance < needed) {
        await sendMessage(
          chatId,
          `Your wallet needs at least <b>${fmtDrops(needed)} XRP</b> to open the trust line for $${esc(claim.ticker ?? 'tokens')}. ` +
            `It has ${fmtDrops(balance)} XRP. Add XRP and tap Claim again.`,
          [[btn('Fund wallet', 'menu:fund'), btn('My tokens', 'menu:tokens')], [btn('Main menu', 'menu:home')]],
        );
        return;
      }
      await client.connect();
      await submitWalletTx(client, wallet, {
        TransactionType: 'TrustSet',
        LimitAmount: { currency: claim.currency_code, issuer: claim.issuer, value: claim.amount },
      });
    }
    const hash = await finishTokenEscrow({
      network: claimNetwork,
      wallet,
      owner: claim.owner,
      sequence: claim.escrow_sequence,
      condition: claim.escrow_condition,
      fulfillment,
    });
    updateDevClaim(claim.id, { status: 'claimed', claimTxHash: hash, error: null }, new Date().toISOString());
    await sendMessage(
      chatId,
      `<b>Dev tokens claimed</b>\n\n` +
        `${fmtToken(claim.amount)} $${esc(claim.ticker ?? 'tokens')} are now in your wallet on ${label}.\n\n` +
        `Tx: ${explorerTx(claimNetwork, hash)}`,
      [
        [btn('My wallet', 'menu:wallet'), btn('My tokens', 'menu:tokens')],
        [btn('Main menu', 'menu:home')],
      ],
    );
  } catch (error) {
    const message = error?.message ?? 'Could not claim the dev tokens.';
    console.error('[bot] dev claim failed:', message);
    await sendMessage(chatId, `Could not claim $${esc(claim.ticker ?? 'tokens')}: ${esc(message)}`, [
      [btn('Try again', `devclaim:${claim.id}`), btn('My tokens', 'menu:tokens')],
      [btn('Main menu', 'menu:home')],
    ]);
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}

/* ---------- Message handlers ---------- */

async function handleCommand(chatId, userId, network, command, args) {
  switch (command) {
    case 'start':
      await sendMainMenu(chatId, userId, network);
      return;
    case 'help':
      await sendHelp(chatId, userId, network);
      return;
    case 'wallet': {
      const created = !getBotWallet(userId, network);
      await sendWallet(chatId, userId, network, { created });
      return;
    }
    case 'import': {
      await startWalletImport(chatId, userId, network);
      return;
    }
    case 'lock': {
      forgetKey(userId, network);
      const current = loadSession(userId);
      if (current.state === 'unlock') resetSession(userId, network);
      await sendMessage(
        chatId,
        '<b>Keys locked</b>\n\nThe bot no longer has your wallet key in memory. It will ask for your password or key again before launch, trade or escrow.',
        [[btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')]],
      );
      return;
    }
    case 'fund':
      await sendFundMenu(chatId, userId, network);
      return;
    case 'launch':
      await startLaunch(chatId, userId, network);
      return;
    case 'presales':
    case 'presale':
      await showPresales(chatId, userId, network);
      return;
    case 'mytokens':
    case 'tokens':
      await showMyTokens(chatId, userId, network);
      return;
    case 'trade': {
      const tradeArg = String(args[0] ?? '').trim();
      const tradeIssuer = tradeArg.split(/[:/\s]/)[0];
      if (tradeArg && isAddress(tradeIssuer)) {
        await handleTokenAddress(chatId, userId, network, tradeArg);
        return;
      }
      await sendTradePrompt(chatId, userId, network);
      return;
    }
    case 'earnings':
      await sendEarnings(chatId, userId, network);
      return;
    case 'escrow':
    case 'escrows':
      await sendEscrows(chatId, userId, network);
      return;
    case 'fees':
      await sendFees(chatId, userId, network);
      return;
    case 'sniper': {
      if (args[0]) {
        const value = setSniperBuyXrp(userId, network, args[0]);
        if (!value) {
          await sendMessage(
            chatId,
            'Send /sniper &lt;amount&gt; with an amount from 0.01 to 100000 XRP. Example: /sniper 2',
            [[btn('Main menu', 'menu:home')]],
          );
          return;
        }
        await sendMessage(
          chatId,
          `Sniper buy amount is now <b>${fmtXrp(value)} XRP</b> on ${NETWORK_MAP[network].label}.`,
          [[btn('Sniper', 'menu:sniper'), btn('Main menu', 'menu:home')]],
        );
        return;
      }
      await sendSniper(chatId, userId, network);
      return;
    }
    case 'network':
      await sendNetworkMenu(chatId, userId, network);
      return;
    case 'cancel': {
      resetSession(userId, network);
      await sendMainMenu(chatId, userId, network, 'Cancelled.');
      return;
    }
    case 'edit': {
      const ticker = (args[0] ?? '').replace(/^\$/, '').toUpperCase();
      if (!ticker) {
        await showMyTokens(chatId, userId, network);
        return;
      }
      const wallet = getBotWallet(userId, network);
      const token = wallet
        ? listTokensByOwner(wallet.address, network).find((item) => item.ticker === ticker)
        : null;
      if (!token) {
        await sendMessage(chatId, `No token $${esc(ticker)} from your wallet on ${NETWORK_MAP[network].label}.`, [
          [btn('My tokens', 'menu:tokens'), btn('Main menu', 'menu:home')],
        ]);
        return;
      }
      await showEditMenu(chatId, userId, token.id);
      return;
    }
    default:
      await sendMessage(chatId, 'Unknown command. Send /help to see the commands.', [
        [btn('Main menu', 'menu:home')],
      ]);
  }
}

function isBotPrompted(msg) {
  const text = (msg.text ?? msg.caption ?? '').toLowerCase();
  const username = (botInfo?.username ?? '').toLowerCase();
  if (username && text.includes(`@${username}`)) return true;
  return Boolean(botInfo?.id && msg.reply_to_message?.from?.id === botInfo.id);
}

async function handleMessage(msg) {
  if (!msg.chat || !msg.from) return;
  if (msg.chat.type !== 'private') {
    // In groups and channels, stay quiet unless someone mentions or replies to the bot.
    if (isBotPrompted(msg)) await sendMessage(msg.chat.id, 'Use this bot in a private chat.');
    return;
  }
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const session = loadSession(userId);
  const network = session.network;
  const text = (msg.text ?? '').trim();

  if (text.startsWith('/')) {
    const [rawCommand, ...args] = text.split(/\s+/);
    const command = rawCommand.slice(1).split('@')[0].toLowerCase();
    await handleCommand(chatId, userId, network, command, args);
    return;
  }

  if (msg.photo || msg.document) {
    if (session.state === 'launch' && session.launch?.stage === 'logo') {
      await handleLaunchImage(chatId, userId, session, msg);
      return;
    }
    if (session.state === 'edit' && (session.edit?.field === 'logo' || session.edit?.field === 'banner')) {
      await handleEditImage(chatId, userId, session, msg);
      return;
    }
    await sendMessage(chatId, 'Send /launch to start a launch, or /mytokens to edit a token.', [
      [btn('Main menu', 'menu:home')],
    ]);
    return;
  }

  if (!text) {
    await sendMessage(chatId, 'Send text, or use the menu below.', mainMenu(userId, network));
    return;
  }

  if (session.state === 'unlock') {
    await handleUnlockText(chatId, userId, network, session, text, msg);
    return;
  }

  if (session.state === 'password') {
    await handlePasswordText(chatId, userId, network, session, text, msg);
    return;
  }

  if (session.state === 'escrow') {
    await handleEscrowText(chatId, userId, network, session, text);
    return;
  }

  if (session.state === 'presaleContribute') {
    await executePresaleContribution(chatId, userId, network, session.contribute?.presaleId, text);
    return;
  }

  if (session.state === 'launch') {
    await handleLaunchText(chatId, userId, session, text);
    return;
  }

  if (session.state === 'edit') {
    await handleEditText(chatId, userId, session, text);
    return;
  }

  if (session.state === 'trade') {
    await handleTradeText(chatId, userId, session, text);
    return;
  }

  // Paste a token issuer address (CA) anywhere outside a flow to see the position.
  if (isAddress(text)) {
    await handleTokenAddress(chatId, userId, network, text);
    return;
  }

  if (session.state === 'import') {
    try {
      const imported = await walletFromSecretInput(text);
      const wallet = imported.wallet;
      saveBotWallet({
        telegramUserId: userId,
        network,
        address: wallet.classicAddress,
        encryptedSeed: '',
        createdAt: new Date().toISOString(),
      });
      rememberKey(userId, network, imported.secret);
      if (msg.message_id) {
        void tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
      }
      resetSession(userId, network);
      await sendMessage(
        chatId,
        `<b>Wallet imported</b>\n\nNetwork: <b>${NETWORK_MAP[network].label}</b>\nAddress:\n<code>${wallet.classicAddress}</code>\n\n` +
          'The bot keeps the key in memory only. It does not save it on the server. Send /lock to remove it.\n' +
          'Set a password to use this wallet for launch, trade and escrow without your phrase.\n' +
          'Keep your seed phrase and private key safe.',
        [
          [btn('Set password', 'wallet:password')],
          [btn('Show keys', 'wallet:keys'), btn('Lock keys', 'wallet:lock')],
          [btn('Fund wallet', 'menu:fund'), btn('Refresh balance', 'wallet:refresh')],
          [btn('Launch token', 'menu:launch'), btn('Main menu', 'menu:home')],
        ],
      );
    } catch (error) {
      await sendMessage(chatId, `${esc(error.message || 'Could not import that key.')} Try again, or send /cancel.`, [
        [btn('Cancel', 'flow:cancel')],
      ]);
    }
    return;
  }

  if (session.state === 'fund') {
    const amount = text.replace(/,/g, '').trim();
    if (!/^\d{1,10}(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0) {
      await sendMessage(chatId, 'Send a positive XRP amount, for example 50.', [
        [btn('Cancel', 'fund:cancel')],
      ]);
      return;
    }
    resetSession(userId, network);
    await sendFundingPrompt(chatId, userId, network, amount, { extraRows: [[btn('Choose another amount', 'fund:custom')]] });
    return;
  }

  await sendMessage(chatId, 'Use the menu below, or send /launch to start.', mainMenu(userId, network));
}

async function handleCallback(cb) {
  const userId = String(cb.from.id);
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const data = cb.data ?? '';
  if (!chatId || cb.message?.chat?.type !== 'private') {
    await answerCallback(cb.id, 'Use this bot in a private chat.', true);
    return;
  }
  const session = loadSession(userId);
  const network = session.network;

  if (data === 'menu:home') {
    await answerCallback(cb.id);
    await sendMainMenu(chatId, userId, network);
    return;
  }
  if (data === 'menu:help') {
    await answerCallback(cb.id);
    await sendHelp(chatId, userId, network);
    return;
  }
  if (data === 'menu:wallet') {
    await answerCallback(cb.id);
    await sendWallet(chatId, userId, network, { created: !getBotWallet(userId, network) });
    return;
  }
  if (data === 'menu:launch') {
    await answerCallback(cb.id);
    await startLaunch(chatId, userId, network);
    return;
  }
  if (data === 'menu:presales') {
    await answerCallback(cb.id);
    await showPresales(chatId, userId, network);
    return;
  }
  if (data === 'launch:mode:instant' || data === 'launch:mode:presale') {
    await answerCallback(cb.id);
    if (session.state !== 'launch' || session.launch?.stage !== 'mode' || !getBotWallet(userId, network)) {
      await sendMessage(chatId, 'That step is not active. Send /launch to start again.', [
        [btn('Main menu', 'menu:home')],
      ]);
      return;
    }
    if (data === 'launch:mode:instant') await startInstantLaunch(chatId, userId, network);
    else await startPresaleLaunch(chatId, userId, network);
    return;
  }
  if (data.startsWith('presale:')) {
    const rest = data.slice('presale:'.length);
    if (rest === 'confirm') {
      await handlePresaleConfirm(chatId, userId, network, cb.id, messageId);
      return;
    }
    await answerCallback(cb.id);
    if (rest.startsWith('view:')) {
      await showPresaleDetail(chatId, userId, network, rest.slice('view:'.length));
      return;
    }
    if (rest.startsWith('contribute:')) {
      await startPresaleContribute(chatId, userId, network, rest.slice('contribute:'.length));
      return;
    }
    if (rest.startsWith('goal:')) {
      if (session.state !== 'launch' || session.launch?.stage !== 'presaleGoal') {
        await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
        return;
      }
      await applyPresaleGoal(chatId, userId, session, rest.slice('goal:'.length));
      return;
    }
    if (rest.startsWith('softcap:')) {
      if (session.state !== 'launch' || session.launch?.stage !== 'presaleSoftCap') {
        await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
        return;
      }
      await applyPresaleSoftCap(chatId, userId, session, rest.slice('softcap:'.length));
      return;
    }
    if (rest.startsWith('dur:')) {
      if (session.state !== 'launch' || session.launch?.stage !== 'presaleDuration') {
        await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
        return;
      }
      await applyPresaleDuration(chatId, userId, session, rest.slice('dur:'.length));
      return;
    }
    if (rest.startsWith('lock:')) {
      if (session.state !== 'launch' || session.launch?.stage !== 'presaleLock') {
        await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
        return;
      }
      await applyPresaleLock(chatId, userId, session, rest.slice('lock:'.length));
      return;
    }
    await sendMessage(chatId, 'Unknown presale action.', [[btn('Presales', 'menu:presales'), btn('Main menu', 'menu:home')]]);
    return;
  }
  if (data === 'menu:fund') {
    await answerCallback(cb.id);
    await sendFundMenu(chatId, userId, network);
    return;
  }
  if (data === 'menu:tokens') {
    await answerCallback(cb.id);
    await showMyTokens(chatId, userId, network);
    return;
  }
  if (data === 'menu:trade') {
    await answerCallback(cb.id);
    await sendTradePrompt(chatId, userId, network);
    return;
  }
  if (data === 'menu:earnings') {
    await answerCallback(cb.id);
    await sendEarnings(chatId, userId, network);
    return;
  }
  if (data === 'menu:escrow') {
    await answerCallback(cb.id);
    await sendEscrows(chatId, userId, network);
    return;
  }
  if (data === 'trade:ca') {
    await answerCallback(cb.id);
    await sendTradePrompt(chatId, userId, network);
    return;
  }
  if (data === 'trade:cancel') {
    await answerCallback(cb.id, 'Cancelled.');
    resetSession(userId, network);
    await sendMainMenu(chatId, userId, network, 'Cancelled.');
    return;
  }
  if (data.startsWith('trade:pos:')) {
    await answerCallback(cb.id);
    const token = await resolveToken(data.slice('trade:pos:'.length));
    if (!token) {
      await sendMessage(chatId, 'This token is no longer in the Ember list.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await showPosition(chatId, userId, network, token);
    return;
  }
  if (data.startsWith('trade:buy:')) {
    await answerCallback(cb.id);
    const token = await resolveToken(data.slice('trade:buy:'.length));
    if (!token) {
      await sendMessage(chatId, 'This token is no longer in the Ember list.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await promptBuy(chatId, userId, network, token);
    return;
  }
  if (data.startsWith('trade:buyq:')) {
    await answerCallback(cb.id);
    const parts = data.slice('trade:buyq:'.length).split(':');
    const token = await resolveToken(parts[0]);
    if (!token) {
      await sendMessage(chatId, 'This token is no longer in the Ember list.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await executeBuy(chatId, userId, network, token, parts[1] ?? '');
    return;
  }
  if (data.startsWith('trade:sellcustom:')) {
    await answerCallback(cb.id);
    const token = await resolveToken(data.slice('trade:sellcustom:'.length));
    if (!token) {
      await sendMessage(chatId, 'This token is no longer in the Ember list.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await promptSellCustom(chatId, userId, network, token);
    return;
  }
  if (data.startsWith('trade:sell:')) {
    await answerCallback(cb.id);
    const rest = data.slice('trade:sell:'.length);
    const split = rest.lastIndexOf(':');
    if (split < 0) {
      await sendMessage(chatId, 'Unknown trade action.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    const token = await resolveToken(rest.slice(0, split));
    const percent = Number(rest.slice(split + 1));
    if (!token || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
      await sendMessage(chatId, 'Unknown trade action.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await sellByPercent(chatId, userId, network, token, percent);
    return;
  }
  if (data === 'menu:fees') {
    await answerCallback(cb.id);
    await sendFees(chatId, userId, network);
    return;
  }
  if (data === 'menu:sniper') {
    await answerCallback(cb.id);
    await sendSniper(chatId, userId, network);
    return;
  }
  if (data === 'sniper:keys') {
    await answerCallback(cb.id);
    await sendSniperKeys(chatId, userId, network);
    return;
  }
  if (data === 'menu:network') {
    await answerCallback(cb.id);
    await sendNetworkMenu(chatId, userId, network);
    return;
  }
  if (data.startsWith('net:')) {
    const next = data.slice(4);
    if (!isNetwork(next)) {
      await answerCallback(cb.id, 'Unknown network.', true);
      return;
    }
    resetSession(userId, next);
    await answerCallback(cb.id, `Network: ${NETWORK_MAP[next].label}`);
    await sendMainMenu(chatId, userId, next, `Switched to ${NETWORK_MAP[next].label}.`);
    return;
  }
  if (data === 'escrow:new') {
    await answerCallback(cb.id);
    await startNewEscrow(chatId, userId, network);
    return;
  }
  if (data.startsWith('escrow:tok:')) {
    await answerCallback(cb.id);
    if (session.state !== 'escrow' || session.escrow?.stage !== 'pick') {
      await sendMessage(chatId, 'That token list expired. Send /escrow to start again.', [[btn('Escrows', 'menu:escrow')]]);
      return;
    }
    await promptEscrowAmount(chatId, userId, session, Number(data.slice('escrow:tok:'.length)));
    return;
  }
  if (data === 'escrow:all') {
    await answerCallback(cb.id);
    if (session.state !== 'escrow' || session.escrow?.stage !== 'amount' || !session.escrow.selected) {
      await sendMessage(chatId, 'That step expired. Send /escrow to start again.', [[btn('Escrows', 'menu:escrow')]]);
      return;
    }
    session.escrow.amount = String(session.escrow.selected.balance);
    await promptEscrowEnd(chatId, userId, session);
    return;
  }
  if (data.startsWith('escrow:end:')) {
    await answerCallback(cb.id);
    if (session.state !== 'escrow' || session.escrow?.stage !== 'end' || !session.escrow.selected) {
      await sendMessage(chatId, 'That step expired. Send /escrow to start again.', [[btn('Escrows', 'menu:escrow')]]);
      return;
    }
    await applyEscrowEnd(chatId, userId, network, session, data.slice('escrow:end:'.length));
    return;
  }
  if (data === 'escrow:confirm') {
    await executeNewEscrow(chatId, userId, network, cb.id);
    return;
  }
  if (data === 'escrow:cancel') {
    await answerCallback(cb.id, 'Escrow cancelled.');
    resetSession(userId, network);
    await sendEscrows(chatId, userId, network);
    return;
  }
  if (data === 'escrow:release' || data.startsWith('escrow:release:')) {
    await answerCallback(cb.id);
    const escrowId = data.startsWith('escrow:release:') ? data.slice('escrow:release:'.length) : '';
    const rows = listDevEscrowsByUser(userId, network);
    const target = escrowId || rows.find((row) => row.status === 'pending')?.id;
    if (!target) {
      await sendMessage(chatId, 'Escrow not found.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await releaseEscrowById(chatId, userId, target);
    return;
  }
  if (data.startsWith('devclaim:')) {
    await answerCallback(cb.id);
    await claimDevAllocation(chatId, userId, data.slice('devclaim:'.length));
    return;
  }
  if (data === 'wallet:refresh') {
    await answerCallback(cb.id, 'Balance refreshed.');
    await sendWallet(chatId, userId, network);
    return;
  }
  if (data === 'wallet:keys') {
    await answerCallback(cb.id);
    await sendWalletKeys(chatId, userId, network);
    return;
  }
  if (data === 'wallet:password') {
    await answerCallback(cb.id);
    await startPasswordSetup(chatId, userId, network);
    return;
  }
  if (data === 'wallet:lock') {
    await answerCallback(cb.id, 'Keys locked.');
    forgetKey(userId, network);
    await sendMessage(
      chatId,
      '<b>Keys locked</b>\n\nThe bot no longer has your wallet key in memory. It will ask for your password or key again before launch, trade or escrow.',
      [[btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')]],
    );
    return;
  }
  if (data === 'wallet:removekey') {
    await answerCallback(cb.id);
    const row = getBotWallet(userId, network);
    if (!row || !hasStoredKey(row)) {
      await sendMessage(chatId, 'This wallet has no key copy on the server.', [
        [btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
      ]);
      return;
    }
    await sendMessage(
      chatId,
      '<b>Remove the key copy from the server?</b>\n\n' +
        'First use Show keys and save your 12-word phrase and private key. After you remove the copy, the bot can only sign while the key is in memory.\n\n' +
        'The wallet and its tokens stay on the XRP Ledger.',
      [
        [btn('Remove key from server', 'wallet:removekey:confirm')],
        [btn('Cancel', 'wallet:cancel')],
      ],
    );
    return;
  }
  if (data === 'wallet:removekey:confirm') {
    await answerCallback(cb.id, 'Key copy removed.');
    const row = getBotWallet(userId, network);
    let secret = null;
    if (row && hasStoredKey(row)) {
      try {
        secret = decryptSecret(row.encrypted_seed);
      } catch {
        secret = null;
      }
      clearBotWalletSeed(userId, network);
    }
    if (secret) rememberKey(userId, network, secret);
    await sendMessage(
      chatId,
      '<b>Key copy removed from the server</b>\n\n' +
        (secret
          ? 'The key is now in memory only, for 30 minutes after the last use. Save your 12-word phrase and private key before you lock the keys or close this chat.'
          : 'The old copy could not be read and was removed. Import your wallet key to use the wallet again.'),
      [
        [btn('Show keys', 'wallet:keys'), btn('Lock keys', 'wallet:lock')],
        [btn('My wallet', 'menu:wallet'), btn('Main menu', 'menu:home')],
      ],
    );
    return;
  }
  if (data === 'wallet:import') {
    await answerCallback(cb.id);
    await startWalletImport(chatId, userId, network);
    return;
  }
  if (data === 'wallet:import:confirm') {
    await answerCallback(cb.id);
    await startWalletImport(chatId, userId, network, { force: true });
    return;
  }
  if (data === 'wallet:cancel') {
    await answerCallback(cb.id, 'Cancelled.');
    resetSession(userId, network);
    await sendWallet(chatId, userId, network);
    return;
  }
  if (data === 'fund:custom') {
    await answerCallback(cb.id);
    const next = { state: 'fund', network };
    saveSession(userId, next);
    await sendMessage(chatId, 'Send the XRP amount you want to add, for example 50.', [
      [btn('Cancel', 'fund:cancel')],
    ]);
    return;
  }
  if (data === 'fund:cancel') {
    await answerCallback(cb.id, 'Cancelled.');
    resetSession(userId, network);
    await sendMainMenu(chatId, userId, network);
    return;
  }
  if (data.startsWith('fund:check:')) {
    await handleFundCheck(chatId, userId, cb.id, data.slice('fund:check:'.length));
    return;
  }
  if (data === 'flow:cancel') {
    await answerCallback(cb.id, 'Launch cancelled.');
    forgetLaunchResume(userId, network);
    resetSession(userId, network);
    await sendMainMenu(chatId, userId, network, 'Launch cancelled.');
    return;
  }
  if (data.startsWith('flow:skip:')) {
    await answerCallback(cb.id);
    if (session.state !== 'launch') {
      await sendMessage(chatId, 'No launch is in progress. Send /launch to start.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await handleLaunchSkip(chatId, userId, session, data.slice('flow:skip:'.length));
    return;
  }
  if (data.startsWith('flow:supply:')) {
    await answerCallback(cb.id);
    if (session.state !== 'launch' || session.launch?.stage !== 'supply') {
      await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
      return;
    }
    await applySupply(chatId, userId, session, data.slice('flow:supply:'.length));
    return;
  }
  if (data.startsWith('flow:liq:')) {
    await answerCallback(cb.id);
    if (session.state !== 'launch' || session.launch?.stage !== 'liquidity') {
      await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
      return;
    }
    await applyLiquidity(chatId, userId, session, data.slice('flow:liq:'.length));
    return;
  }
  if (data.startsWith('flow:fee:')) {
    await answerCallback(cb.id);
    if (session.state !== 'launch' || session.launch?.stage !== 'tradingFee') {
      await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
      return;
    }
    await applyTradingFeePercent(chatId, userId, session, data.slice('flow:fee:'.length));
    return;
  }
  if (data.startsWith('flow:dev:')) {
    await answerCallback(cb.id);
    if (session.state !== 'launch' || session.launch?.stage !== 'dev') {
      await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
      return;
    }
    await applyDev(chatId, userId, session, data.slice('flow:dev:'.length));
    return;
  }
  if (data.startsWith('flow:escrow:')) {
    await answerCallback(cb.id);
    if (session.state !== 'launch' || session.launch?.stage !== 'escrow') {
      await sendMessage(chatId, 'That step is no longer active.', [cancelRow()]);
      return;
    }
    await applyEscrowChoice(chatId, userId, session, data.slice('flow:escrow:'.length));
    return;
  }
  if (data === 'flow:confirm') {
    await handleConfirmLaunch(chatId, userId, cb.id, messageId);
    return;
  }
  if (data.startsWith('launchkeys:')) {
    await answerCallback(cb.id);
    const token = getTokenById(data.slice('launchkeys:'.length));
    if (!token || !ownsToken(userId, token)) {
      await sendMessage(chatId, 'Only the wallet that launched this token can view its keys.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    const lines = [`<b>Launch wallet keys for $${esc(token.ticker)}</b>`, ''];
    const show = (label, enc) => {
      if (!enc) {
        lines.push(`${label}: keys were not stored for this launch.`);
        return;
      }
      try {
        const seed = decryptSecret(enc);
        const w = Wallet.fromSeed(seed);
        lines.push(`${label}:`);
        lines.push(`Address: <code>${esc(w.address)}</code>`);
        lines.push(`Seed: <code>${esc(seed)}</code>`);
        lines.push(`Private key: <code>${esc(w.privateKey)}</code>`);
        lines.push('');
      } catch {
        lines.push(`${label}: could not read the stored key.`);
      }
    };
    show('Issuer wallet', token.issuerSeedEnc);
    show('Pool wallet', token.poolSeedEnc);
    const claim = getDevClaimByTokenId(token.id);
    if (claim?.status === 'pending') {
      lines.push('Dev allocation: locked on-chain until you claim it in My tokens.');
      lines.push('');
    }
    lines.push('Anyone with these keys controls those wallets. Keep them safe. Delete this message after you save them.');
    await sendMessage(chatId, lines.join('\n'), [[btn('Back', `edit:menu:${token.id}`), btn('Main menu', 'menu:home')]]);
    return;
  }
  if (data === 'launch:resume') {
    await handleResumeLaunch(chatId, userId, cb.id, messageId);
    return;
  }
  if (data.startsWith('edit:menu:')) {
    await answerCallback(cb.id);
    await showEditMenu(chatId, userId, data.slice('edit:menu:'.length));
    return;
  }
  if (data.startsWith('edit:field:')) {
    await answerCallback(cb.id);
    const rest = data.slice('edit:field:'.length);
    const split = rest.lastIndexOf(':');
    if (split < 0) {
      await sendMessage(chatId, 'Unknown edit action.', [[btn('Main menu', 'menu:home')]]);
      return;
    }
    await promptEditField(chatId, userId, rest.slice(0, split), rest.slice(split + 1));
    return;
  }
  if (data === 'edit:done') {
    await answerCallback(cb.id);
    resetSession(userId, network);
    await sendMainMenu(chatId, userId, network);
    return;
  }
  await answerCallback(cb.id, 'Unknown action.', true);
}

async function handleUpdate(update) {
  try {
    if (update.message) await handleMessage(update.message);
    else if (update.callback_query) await handleCallback(update.callback_query);
  } catch (error) {
    console.error('[bot] update failed:', error);
    const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
    if (chatId) {
      try {
        await sendMessage(chatId, `Something went wrong: ${esc(error?.message || 'unknown error')}. Try again, or send /cancel.`, [
          [btn('Main menu', 'menu:home')],
        ]);
      } catch {
        /* ignore */
      }
    }
    if (update.callback_query) await answerCallback(update.callback_query.id);
  }
}

/* ---------- Startup ---------- */

async function pollLoop() {
  let offset = 0;
  while (running) {
    try {
      const updates = await tg('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      if (!Array.isArray(updates) || updates.length === 0) {
        await sleep(300);
        continue;
      }
      for (const update of updates) {
        offset = update.update_id + 1;
        await handleUpdate(update);
      }
    } catch (error) {
      if (!running) break;
      console.error('[bot] polling error:', error.message);
      await sleep(3000);
    }
  }
}

async function main() {
  botInfo = await tg('getMe');
  setSetting('bot_username', botInfo.username ?? '');
  try {
    await tg('deleteWebhook', { drop_pending_updates: false });
  } catch {
    /* a webhook may not be set */
  }
  try {
    await tg('setMyCommands', {
      commands: [
        { command: 'start', description: 'Main menu' },
        { command: 'wallet', description: 'Create or view your wallet' },
        { command: 'import', description: 'Import a wallet from a seed phrase or key' },
        { command: 'lock', description: 'Remove your wallet key from bot memory' },
        { command: 'fund', description: 'Fund your wallet from an external link' },
        { command: 'launch', description: 'Launch a token' },
        { command: 'mytokens', description: 'View and edit your tokens' },
        { command: 'trade', description: 'Check a token position, buy or sell' },
        { command: 'earnings', description: 'Your developer earnings from trades' },
        { command: 'escrow', description: 'View, create and claim token escrows' },
        { command: 'presales', description: 'View presales, stats and contribute XRP' },
        { command: 'fees', description: 'Fee rule and fees earned' },
        { command: 'sniper', description: 'Your sniper wallet, buy amount and keys' },
        { command: 'network', description: 'Switch network' },
        { command: 'cancel', description: 'Stop the current step' },
        { command: 'help', description: 'How to use this bot' },
      ],
    });
  } catch (error) {
    console.error('[bot] could not set commands:', error.message);
  }
  try {
    await tg('setMyShortDescription', {
      short_description:
        'Launch and trade XRPL tokens in Telegram. Lock dev tokens in escrow and get your own sniper wallet.',
    });
    await tg('setMyDescription', {
      description:
        'Ember launches and trades XRPL tokens in Telegram.\n\n' +
        'Launch: claim your dev tokens to your wallet, lock them in escrow until a release time, or claim them later from My tokens. Launch fee: 10% of pool liquidity, paid on top.\n\n' +
        'Trade: paste a token address (CA) to see your position, buy with XRP or sell your tokens.\n\n' +
        'Set a wallet password to use the bot for launch, trade and escrow. Save your 12-word phrase and private key too. Issuer and LP keys are burned at launch.',
    });
  } catch (error) {
    console.error('[bot] could not set the bot description:', error.message);
  }

  console.log(`Ember bot @${botInfo.username ?? 'unknown'} is running (long polling).`);
  console.log(`Default network: ${NETWORK_MAP[DEFAULT_NETWORK].label}.`);
  try {
    console.log(`[db] database: ${DB_PATH} (${listTokens().length} token(s) stored).`);
  } catch (error) {
    console.warn('[db] could not read token count:', error?.message ?? error);
  }
  if (TOML_REGISTRY_ENABLED) {
    console.log(`[registry] TOML sync is on for https://${LAUNCH_DOMAIN}/.well-known/xrp-ledger.toml`);
  } else {
    console.log('[registry] TOML sync is off. Set EMBER_LAUNCH_DOMAIN and EMBER_TOML_SYNC_KEY, then restart.');
  }
  void syncAllTokensToRegistry().catch((error) => {
    console.warn('[registry] startup sync failed:', error?.message ?? error);
  });

  // Repair sync: send tokens that the TOML Worker does not list yet.
  let registrySyncBusy = false;
  setInterval(() => {
    if (registrySyncBusy) return;
    registrySyncBusy = true;
    void syncMissingTokensToRegistry()
      .catch((error) => {
        console.warn('[registry] repair sync failed:', error?.message ?? error);
      })
      .finally(() => {
        registrySyncBusy = false;
      });
  }, 120_000);

  setInterval(() => {
    void checkPendingFunding();
  }, 6000);
  void checkPendingFunding();

  setInterval(() => {
    void checkPendingEscrows();
  }, 5000);
  void checkPendingEscrows();

  // Presale monitor: end presales at the deadline, launch tokens 1 hour later, refund failed presales.
  setInterval(() => {
    void processPresales();
  }, 10_000);
  void processPresales();

  const stop = () => {
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await pollLoop();
}

main().catch((error) => {
  console.error('[bot] failed to start:', error.message);
  process.exit(1);
});
