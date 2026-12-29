import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from './config.mjs';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

// The first claim-later build used a separate claim account. That table was
// never used in production. Drop it so the escrow-based schema can be created.
const legacyDevClaims = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dev_claims'")
  .get();
if (legacyDevClaims) {
  const columns = db.prepare('PRAGMA table_info(dev_claims)').all();
  if (columns.some((column) => column.name === 'claim_address')) {
    db.exec('DROP TABLE dev_claims');
  }
}

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    issuer TEXT NOT NULL,
    owner TEXT NOT NULL,
    pool TEXT NOT NULL,
    name TEXT NOT NULL,
    ticker TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    logo_url TEXT,
    banner_url TEXT,
    website TEXT,
    twitter TEXT,
    telegram TEXT,
    supply TEXT NOT NULL,
    liquidity_xrp TEXT NOT NULL,
    dev_percent REAL NOT NULL,
    pool_percent REAL NOT NULL,
    trading_fee INTEGER NOT NULL,
    currency_code TEXT NOT NULL,
    lp_token_currency TEXT NOT NULL DEFAULT '',
    lp_token_issuer TEXT NOT NULL DEFAULT '',
    txs_json TEXT NOT NULL,
    amm_create_hash TEXT NOT NULL,
    fee_percent REAL NOT NULL DEFAULT 0,
    fee_xrp TEXT NOT NULL DEFAULT '0',
    fee_drops TEXT NOT NULL DEFAULT '0',
    fee_tx_hash TEXT,
    fee_address TEXT,
    source TEXT NOT NULL DEFAULT 'web',
    telegram_user_id TEXT,
    buy_slippage REAL,
    sell_slippage REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(network, issuer)
  );

  CREATE INDEX IF NOT EXISTS idx_tokens_created ON tokens(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_tokens_network_created ON tokens(network, created_at DESC);

  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    telegram_file_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS challenges (
    nonce TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    network TEXT NOT NULL,
    purpose TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    network TEXT NOT NULL,
    purpose TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_wallets (
    telegram_user_id TEXT NOT NULL,
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    encrypted_seed TEXT NOT NULL,
    protected_seed TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (telegram_user_id, network)
  );

  CREATE TABLE IF NOT EXISTS fund_requests (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    telegram_user_id TEXT,
    amount_xrp TEXT,
    baseline_drops TEXT NOT NULL DEFAULT '0',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    funded_at TEXT,
    funded_drops TEXT,
    notified_at TEXT
  );

  CREATE TABLE IF NOT EXISTS bot_sessions (
    telegram_user_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS platform_wallets (
    network TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    encrypted_seed TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sniper_wallets (
    telegram_user_id TEXT NOT NULL,
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    encrypted_seed TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (telegram_user_id, network)
  );

  CREATE TABLE IF NOT EXISTS sniper_trades (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    issuer TEXT,
    ticker TEXT,
    address TEXT,
    tx_hash TEXT,
    xrp_drops TEXT NOT NULL DEFAULT '0',
    tokens TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_escrows (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    token_id TEXT,
    telegram_user_id TEXT,
    owner TEXT NOT NULL,
    issuer TEXT NOT NULL,
    currency_code TEXT NOT NULL,
    ticker TEXT,
    amount TEXT NOT NULL,
    finish_after INTEGER NOT NULL,
    cancel_after INTEGER NOT NULL,
    begin_at INTEGER NOT NULL DEFAULT 0,
    sequence INTEGER NOT NULL,
    create_tx_hash TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    finish_tx_hash TEXT,
    error TEXT,
    notified_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dev_claims (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    token_id TEXT,
    telegram_user_id TEXT,
    owner TEXT NOT NULL,
    issuer TEXT NOT NULL,
    currency_code TEXT NOT NULL,
    ticker TEXT,
    amount TEXT NOT NULL,
    escrow_sequence INTEGER NOT NULL,
    escrow_condition TEXT NOT NULL,
    encrypted_fulfillment TEXT NOT NULL,
    escrow_cancel_after INTEGER,
    create_tx_hash TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    claim_tx_hash TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dev_claims_owner ON dev_claims(owner, network);

  CREATE TABLE IF NOT EXISTS dev_earnings (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    token_id TEXT,
    issuer TEXT,
    ticker TEXT,
    owner TEXT NOT NULL,
    trader_telegram_user_id TEXT,
    trader_address TEXT,
    side TEXT NOT NULL,
    trade_xrp_drops TEXT NOT NULL DEFAULT '0',
    fee_drops TEXT NOT NULL DEFAULT '0',
    tx_hash TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS external_token_aliases (
    alias TEXT PRIMARY KEY,
    token_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_external_token_aliases_token_id ON external_token_aliases(token_id);
`);

function ensureColumn(table, name, ddl) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  }
}

// Older databases were created before launch fees and Telegram support.
ensureColumn('tokens', 'logo_url', 'TEXT');
ensureColumn('tokens', 'banner_url', 'TEXT');
ensureColumn('tokens', 'fee_xrp', "TEXT NOT NULL DEFAULT '0'");
ensureColumn('tokens', 'fee_drops', "TEXT NOT NULL DEFAULT '0'");
ensureColumn('tokens', 'fee_tx_hash', 'TEXT');
ensureColumn('tokens', 'fee_address', 'TEXT');
ensureColumn('tokens', 'source', "TEXT NOT NULL DEFAULT 'web'");
ensureColumn('tokens', 'telegram_user_id', 'TEXT');
ensureColumn('tokens', 'buy_slippage', 'REAL');
ensureColumn('tokens', 'sell_slippage', 'REAL');
ensureColumn('tokens', 'issuer_seed_enc', 'TEXT');
ensureColumn('tokens', 'pool_seed_enc', 'TEXT');
ensureColumn('assets', 'telegram_file_id', 'TEXT');
ensureColumn('dev_escrows', 'notified_at', 'TEXT');
ensureColumn('dev_escrows', 'begin_at', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('bot_wallets', 'protected_seed', "TEXT NOT NULL DEFAULT ''");

// Older databases had one global sniper wallet per network, with no owner.
if (!db.prepare('PRAGMA table_info(sniper_wallets)').all().some((column) => column.name === 'telegram_user_id')) {
  db.exec('DROP TABLE sniper_wallets');
  db.exec(`CREATE TABLE sniper_wallets (
    telegram_user_id TEXT NOT NULL,
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    encrypted_seed TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (telegram_user_id, network)
  )`);
}

export function rowToToken(row) {
  if (!row) return null;
  let txs = {};
  try {
    txs = JSON.parse(row.txs_json);
  } catch {
    txs = {};
  }
  return {
    id: row.id,
    network: row.network,
    issuer: row.issuer,
    owner: row.owner,
    pool: row.pool,
    name: row.name,
    ticker: row.ticker,
    description: row.description,
    logoUrl: row.logo_url,
    bannerUrl: row.banner_url ?? null,
    website: row.website,
    twitter: row.twitter,
    telegram: row.telegram,
    supply: row.supply,
    liquidityXrp: row.liquidity_xrp,
    devPercent: row.dev_percent,
    poolPercent: row.pool_percent,
    tradingFee: row.trading_fee,
    currencyCode: row.currency_code,
    lpTokenCurrency: row.lp_token_currency,
    lpTokenIssuer: row.lp_token_issuer,
    txs,
    ammCreateHash: row.amm_create_hash,
    feePercent: Number(row.fee_percent ?? 0),
    feeXrp: row.fee_xrp ?? '0',
    feeDrops: row.fee_drops ?? '0',
    feeTxHash: row.fee_tx_hash ?? null,
    feeAddress: row.fee_address ?? null,
    source: row.source ?? 'web',
    telegramUserId: row.telegram_user_id ?? null,
    buySlippage: row.buy_slippage ?? null,
    sellSlippage: row.sell_slippage ?? null,
    issuerSeedEnc: row.issuer_seed_enc ?? null,
    poolSeedEnc: row.pool_seed_enc ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listTokens(network) {
  const rows = network
    ? db.prepare('SELECT * FROM tokens WHERE network = ? ORDER BY created_at DESC LIMIT 200').all(network)
    : db.prepare('SELECT * FROM tokens ORDER BY created_at DESC LIMIT 200').all();
  return rows.map(rowToToken);
}

export function getToken(network, issuer) {
  return rowToToken(
    db.prepare('SELECT * FROM tokens WHERE network = ? AND issuer = ?').get(network, issuer),
  );
}

export function getTokenById(id) {
  return rowToToken(db.prepare('SELECT * FROM tokens WHERE id = ?').get(id));
}

export function insertToken(token) {
  db.prepare(
    `INSERT INTO tokens (
      id, network, issuer, owner, pool, name, ticker, description, logo_url, banner_url, website, twitter, telegram,
      supply, liquidity_xrp, dev_percent, pool_percent, trading_fee, currency_code,
      lp_token_currency, lp_token_issuer, txs_json, amm_create_hash,
      fee_percent, fee_xrp, fee_drops, fee_tx_hash, fee_address, source, telegram_user_id,
      buy_slippage, sell_slippage, issuer_seed_enc, pool_seed_enc, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token.id,
    token.network,
    token.issuer,
    token.owner,
    token.pool,
    token.name,
    token.ticker,
    token.description,
    token.logoUrl,
    token.bannerUrl ?? null,
    token.website,
    token.twitter,
    token.telegram,
    token.supply,
    token.liquidityXrp,
    token.devPercent,
    token.poolPercent,
    token.tradingFee,
    token.currencyCode,
    token.lpTokenCurrency,
    token.lpTokenIssuer,
    JSON.stringify(token.txs),
    token.ammCreateHash,
    token.feePercent ?? 0,
    token.feeXrp ?? '0',
    token.feeDrops ?? '0',
    token.feeTxHash ?? null,
    token.feeAddress ?? null,
    token.source ?? 'web',
    token.telegramUserId ?? null,
    token.buySlippage ?? null,
    token.sellSlippage ?? null,
    token.issuerSeedEnc ?? null,
    token.poolSeedEnc ?? null,
    token.createdAt,
    token.updatedAt,
  );
  return getToken(token.network, token.issuer);
}

export function listTokensByOwner(owner, network) {
  const rows = network
    ? db.prepare('SELECT * FROM tokens WHERE owner = ? AND network = ? ORDER BY created_at DESC LIMIT 100').all(owner, network)
    : db.prepare('SELECT * FROM tokens WHERE owner = ? ORDER BY created_at DESC LIMIT 100').all(owner);
  return rows.map(rowToToken);
}

export function getFeeTotals(network) {
  const rows = network
    ? db.prepare('SELECT fee_drops FROM tokens WHERE network = ?').all(network)
    : db.prepare('SELECT fee_drops FROM tokens').all();
  let drops = 0n;
  for (const row of rows) {
    try {
      drops += BigInt(row.fee_drops ?? '0');
    } catch {
      /* ignore malformed legacy values */
    }
  }
  return { feeDrops: drops.toString() };
}

export function updateTokenMeta(network, issuer, meta, updatedAt) {
  db.prepare(
    `UPDATE tokens SET
      name = ?, description = ?, logo_url = ?, banner_url = ?, website = ?, twitter = ?, telegram = ?, updated_at = ?
     WHERE network = ? AND issuer = ?`,
  ).run(
    meta.name,
    meta.description ?? '',
    meta.logoUrl ?? null,
    meta.bannerUrl ?? null,
    meta.website ?? null,
    meta.twitter ?? null,
    meta.telegram ?? null,
    updatedAt,
    network,
    issuer,
  );
  return getToken(network, issuer);
}

/* ---------- Assets ---------- */

export function insertAsset({ id, mime, data, telegramFileId, createdAt }) {
  db.prepare(
    'INSERT INTO assets (id, mime, data, telegram_file_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, mime, data, telegramFileId ?? null, createdAt);
}

export function getAsset(id) {
  return db.prepare('SELECT id, mime, data, telegram_file_id FROM assets WHERE id = ?').get(id);
}

/* ---------- Auth ---------- */

export function insertChallenge({ nonce, address, network, purpose, expiresAt, createdAt }) {
  db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(Date.now() - 60_000);
  db.prepare(
    'INSERT INTO challenges (nonce, address, network, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(nonce, address, network, purpose, expiresAt, createdAt);
}

export function getChallenge(nonce) {
  return db.prepare('SELECT * FROM challenges WHERE nonce = ?').get(nonce);
}

export function consumeChallenge(nonce, now) {
  const result = db
    .prepare('UPDATE challenges SET used_at = ? WHERE nonce = ? AND used_at IS NULL')
    .run(now, nonce);
  return result.changes === 1;
}

export function insertSession({ tokenHash, address, network, purpose, expiresAt, createdAt }) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare(
    'INSERT INTO sessions (token_hash, address, network, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(tokenHash, address, network, purpose, expiresAt, createdAt);
}

export function getSession(tokenHash) {
  return db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash);
}

/* ---------- Telegram bot wallets ---------- */

export function getBotWallet(telegramUserId, network) {
  return db
    .prepare('SELECT * FROM bot_wallets WHERE telegram_user_id = ? AND network = ?')
    .get(String(telegramUserId), network);
}

export function getBotWalletByAddress(address) {
  return db.prepare('SELECT * FROM bot_wallets WHERE address = ?').get(address);
}

export function insertBotWallet({ telegramUserId, network, address, encryptedSeed, protectedSeed = '', createdAt }) {
  db.prepare(
    'INSERT INTO bot_wallets (telegram_user_id, network, address, encrypted_seed, protected_seed, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(String(telegramUserId), network, address, encryptedSeed, protectedSeed ?? '', createdAt);
  return getBotWallet(telegramUserId, network);
}

export function saveBotWallet({ telegramUserId, network, address, encryptedSeed, protectedSeed = '', createdAt }) {
  const existing = getBotWallet(telegramUserId, network);
  if (existing) {
    // A different wallet key makes the old password lock invalid.
    db.prepare(
      'UPDATE bot_wallets SET address = ?, encrypted_seed = ?, protected_seed = ?, created_at = ? WHERE telegram_user_id = ? AND network = ?',
    ).run(address, encryptedSeed, protectedSeed ?? '', createdAt, String(telegramUserId), network);
  } else {
    insertBotWallet({ telegramUserId, network, address, encryptedSeed, protectedSeed, createdAt });
  }
  return getBotWallet(telegramUserId, network);
}

/** Save a wallet key encrypted with the user's password. The password itself is not stored. */
export function saveBotWalletPassword(telegramUserId, network, protectedSeed) {
  db.prepare('UPDATE bot_wallets SET protected_seed = ? WHERE telegram_user_id = ? AND network = ?').run(
    protectedSeed ?? '',
    String(telegramUserId),
    network,
  );
  return getBotWallet(telegramUserId, network);
}

/** Remove the old encrypted key copy from the server. The wallet stays, as watch-only. */
export function clearBotWalletSeed(telegramUserId, network) {
  db.prepare("UPDATE bot_wallets SET encrypted_seed = '' WHERE telegram_user_id = ? AND network = ?").run(
    String(telegramUserId),
    network,
  );
  return getBotWallet(telegramUserId, network);
}

/* ---------- Funding requests ---------- */

export function insertFundRequest(request) {
  db.prepare(
    `INSERT INTO fund_requests (
      id, network, address, telegram_user_id, amount_xrp, baseline_drops, status, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(
    request.id,
    request.network,
    request.address,
    request.telegramUserId ?? null,
    request.amountXrp ?? null,
    request.baselineDrops,
    request.createdAt,
    request.expiresAt,
  );
  return getFundRequest(request.id);
}

export function getFundRequest(id) {
  return db.prepare('SELECT * FROM fund_requests WHERE id = ?').get(id);
}

export function listPendingFundRequests(nowIso) {
  return db
    .prepare("SELECT * FROM fund_requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at ASC")
    .all(nowIso);
}

export function markFundRequestFunded(id, fundedAt, fundedDrops) {
  db.prepare(
    "UPDATE fund_requests SET status = 'funded', funded_at = ?, funded_drops = ? WHERE id = ? AND status = 'pending'",
  ).run(fundedAt, String(fundedDrops), id);
  return getFundRequest(id);
}

export function markFundRequestNotified(id, notifiedAt) {
  db.prepare('UPDATE fund_requests SET notified_at = ? WHERE id = ?').run(notifiedAt, id);
}

export function expireFundRequests(nowIso) {
  db.prepare("UPDATE fund_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(nowIso);
}

export function expirePendingFundRequestsForUser(telegramUserId) {
  db.prepare(
    "UPDATE fund_requests SET status = 'expired' WHERE telegram_user_id = ? AND status = 'pending'",
  ).run(String(telegramUserId));
}

/* ---------- Bot sessions ---------- */

export function getBotSession(telegramUserId) {
  const row = db.prepare('SELECT * FROM bot_sessions WHERE telegram_user_id = ?').get(String(telegramUserId));
  if (!row) return null;
  try {
    return JSON.parse(row.data_json);
  } catch {
    return null;
  }
}

export function setBotSession(telegramUserId, data, updatedAt) {
  db.prepare(
    `INSERT INTO bot_sessions (telegram_user_id, data_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(telegram_user_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
  ).run(String(telegramUserId), JSON.stringify(data ?? {}), updatedAt);
}

export function clearBotSession(telegramUserId) {
  db.prepare('DELETE FROM bot_sessions WHERE telegram_user_id = ?').run(String(telegramUserId));
}

/* ---------- Platform fee wallets ---------- */

export function getPlatformWallet(network) {
  return db.prepare('SELECT * FROM platform_wallets WHERE network = ?').get(network);
}

export function insertPlatformWallet({ network, address, encryptedSeed, createdAt }) {
  db.prepare(
    'INSERT INTO platform_wallets (network, address, encrypted_seed, created_at) VALUES (?, ?, ?, ?)',
  ).run(network, address, encryptedSeed, createdAt);
  return getPlatformWallet(network);
}

/* ---------- Sniper wallet ---------- */

export function getSniperWallet(telegramUserId, network) {
  return db
    .prepare('SELECT * FROM sniper_wallets WHERE telegram_user_id = ? AND network = ?')
    .get(String(telegramUserId), network);
}

export function insertSniperWallet({ telegramUserId, network, address, encryptedSeed, createdAt }) {
  db.prepare(
    'INSERT INTO sniper_wallets (telegram_user_id, network, address, encrypted_seed, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(String(telegramUserId), network, address, encryptedSeed, createdAt);
  return getSniperWallet(telegramUserId, network);
}

export function insertSniperTrade(trade) {
  db.prepare(
    `INSERT INTO sniper_trades (id, network, issuer, ticker, address, tx_hash, xrp_drops, tokens, status, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    trade.id,
    trade.network,
    trade.issuer ?? null,
    trade.ticker ?? null,
    trade.address ?? null,
    trade.txHash ?? null,
    trade.xrpDrops ?? '0',
    trade.tokens ?? '',
    trade.status,
    trade.error ?? null,
    trade.createdAt ?? new Date().toISOString(),
  );
}

/* ---------- Dev trade earnings ---------- */

export function insertDevEarning(earning) {
  db.prepare(
    `INSERT INTO dev_earnings (
      id, network, token_id, issuer, ticker, owner, trader_telegram_user_id, trader_address,
      side, trade_xrp_drops, fee_drops, tx_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    earning.id,
    earning.network,
    earning.tokenId ?? null,
    earning.issuer ?? null,
    earning.ticker ?? null,
    earning.owner,
    earning.traderTelegramUserId ?? null,
    earning.traderAddress ?? null,
    earning.side,
    String(earning.tradeXrpDrops ?? '0'),
    String(earning.feeDrops ?? '0'),
    earning.txHash ?? null,
    earning.createdAt ?? new Date().toISOString(),
  );
}

export function listDevEarningsByOwner(owner, network) {
  return db
    .prepare('SELECT * FROM dev_earnings WHERE owner = ? AND network = ? ORDER BY created_at DESC LIMIT 200')
    .all(owner, network);
}

/* ---------- Dev escrows ---------- */

export function insertDevEscrow(escrow) {
  const now = escrow.createdAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO dev_escrows (
      id, network, token_id, telegram_user_id, owner, issuer, currency_code, ticker, amount,
      finish_after, cancel_after, begin_at, sequence, create_tx_hash, status, finish_tx_hash, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    escrow.id,
    escrow.network,
    escrow.tokenId ?? null,
    escrow.telegramUserId ?? null,
    escrow.owner,
    escrow.issuer,
    escrow.currencyCode,
    escrow.ticker ?? null,
    escrow.amount,
    Number(escrow.finishAfter),
    Number(escrow.cancelAfter),
    Number(escrow.beginAt ?? Math.floor(Date.now() / 1000)),
    Number(escrow.sequence),
    escrow.createTxHash ?? null,
    escrow.status ?? 'pending',
    escrow.finishTxHash ?? null,
    escrow.error ?? null,
    now,
    escrow.updatedAt ?? now,
  );
  return db.prepare('SELECT * FROM dev_escrows WHERE id = ?').get(escrow.id);
}

export function getDevEscrow(id) {
  return db.prepare('SELECT * FROM dev_escrows WHERE id = ?').get(id);
}

export function listDevEscrowsByUser(telegramUserId, network) {
  return network
    ? db
        .prepare('SELECT * FROM dev_escrows WHERE telegram_user_id = ? AND network = ? ORDER BY created_at DESC LIMIT 50')
        .all(String(telegramUserId), network)
    : db
        .prepare('SELECT * FROM dev_escrows WHERE telegram_user_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(String(telegramUserId));
}

export function listEscrowsByOwner(owner, network) {
  return network
    ? db
        .prepare('SELECT * FROM dev_escrows WHERE owner = ? AND network = ? ORDER BY created_at DESC LIMIT 100')
        .all(owner, network)
    : db.prepare('SELECT * FROM dev_escrows WHERE owner = ? ORDER BY created_at DESC LIMIT 100').all(owner);
}

export function listPendingDevEscrows() {
  return db.prepare("SELECT * FROM dev_escrows WHERE status = 'pending' ORDER BY finish_after ASC").all();
}

export function updateDevEscrow(id, fields, updatedAt) {
  const current = getDevEscrow(id);
  if (!current) return null;
  db.prepare(
    `UPDATE dev_escrows SET status = ?, finish_tx_hash = ?, error = ?, notified_at = ?, updated_at = ? WHERE id = ?`,
  ).run(
    fields.status ?? current.status,
    fields.finishTxHash ?? current.finish_tx_hash,
    Object.hasOwn(fields, 'error') ? fields.error : current.error,
    Object.hasOwn(fields, 'notifiedAt') ? fields.notifiedAt : current.notified_at,
    updatedAt ?? new Date().toISOString(),
    id,
  );
  return getDevEscrow(id);
}

/* ---------- Dev claim-later allocations ---------- */

export function insertDevClaim(claim) {
  const now = claim.createdAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO dev_claims (
      id, network, token_id, telegram_user_id, owner, issuer, currency_code, ticker, amount,
      escrow_sequence, escrow_condition, encrypted_fulfillment, escrow_cancel_after, create_tx_hash,
      status, claim_tx_hash, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    claim.id,
    claim.network,
    claim.tokenId ?? null,
    claim.telegramUserId ?? null,
    claim.owner,
    claim.issuer,
    claim.currencyCode,
    claim.ticker ?? null,
    claim.amount,
    Number(claim.escrowSequence),
    claim.condition,
    claim.encryptedFulfillment,
    claim.cancelAfter === undefined || claim.cancelAfter === null ? null : Number(claim.cancelAfter),
    claim.createTxHash ?? null,
    claim.status ?? 'pending',
    claim.claimTxHash ?? null,
    claim.error ?? null,
    now,
    claim.updatedAt ?? now,
  );
  return getDevClaim(claim.id);
}

export function getDevClaim(id) {
  return db.prepare('SELECT * FROM dev_claims WHERE id = ?').get(id) ?? null;
}

export function getDevClaimByTokenId(tokenId) {
  return db.prepare('SELECT * FROM dev_claims WHERE token_id = ? ORDER BY created_at DESC LIMIT 1').get(tokenId) ?? null;
}

export function listDevClaimsByOwner(owner, network) {
  return network
    ? db
        .prepare('SELECT * FROM dev_claims WHERE owner = ? AND network = ? ORDER BY created_at DESC LIMIT 100')
        .all(owner, network)
    : db.prepare('SELECT * FROM dev_claims WHERE owner = ? ORDER BY created_at DESC LIMIT 100').all(owner);
}

export function updateDevClaim(id, fields, updatedAt) {
  const current = getDevClaim(id);
  if (!current) return null;
  db.prepare(
    `UPDATE dev_claims SET status = ?, claim_tx_hash = ?, error = ?, updated_at = ? WHERE id = ?`,
  ).run(
    fields.status ?? current.status,
    fields.claimTxHash ?? current.claim_tx_hash,
    Object.hasOwn(fields, 'error') ? fields.error : current.error,
    updatedAt ?? new Date().toISOString(),
    id,
  );
  return getDevClaim(id);
}

/* ---------- Settings ---------- */

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, String(value), new Date().toISOString());
}

/* ---------- External token aliases ---------- */

export function getExternalTokenId(alias) {
  const row = db.prepare('SELECT token_id FROM external_token_aliases WHERE alias = ?').get(alias);
  return row ? row.token_id : null;
}

export function getExternalTokenAlias(tokenId) {
  const row = db.prepare('SELECT alias FROM external_token_aliases WHERE token_id = ?').get(tokenId);
  return row ? row.alias : null;
}

export function saveExternalTokenAlias(alias, tokenId) {
  db.prepare(
    `INSERT INTO external_token_aliases (alias, token_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(alias) DO UPDATE SET token_id = excluded.token_id`,
  ).run(alias, tokenId, new Date().toISOString());
}
