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

  CREATE TABLE IF NOT EXISTS presales (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    owner TEXT NOT NULL,
    telegram_user_id TEXT,
    issuer TEXT NOT NULL,
    escrow TEXT NOT NULL,
    currency_code TEXT NOT NULL,
    name TEXT NOT NULL,
    ticker TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    logo_url TEXT,
    website TEXT,
    twitter TEXT,
    telegram TEXT,
    supply TEXT NOT NULL,
    dev_percent INTEGER NOT NULL DEFAULT 0,
    investor_percent INTEGER NOT NULL,
    lp_percent INTEGER NOT NULL,
    dev_tokens TEXT NOT NULL DEFAULT '0',
    investor_tokens TEXT NOT NULL DEFAULT '0',
    lp_tokens TEXT NOT NULL DEFAULT '0',
    goal_drops TEXT NOT NULL,
    soft_cap_drops TEXT NOT NULL,
    raised_drops TEXT NOT NULL DEFAULT '0',
    duration_hours INTEGER NOT NULL,
    dev_lock_days INTEGER NOT NULL,
    trading_fee INTEGER NOT NULL DEFAULT 300,
    starts_at INTEGER,
    ends_at INTEGER,
    launch_at INTEGER,
    status TEXT NOT NULL DEFAULT 'draft',
    milestones TEXT NOT NULL DEFAULT '',
    fee_drops TEXT NOT NULL DEFAULT '0',
    fee_address TEXT,
    fee_tx_hash TEXT,
    txs_json TEXT NOT NULL DEFAULT '{}',
    funding_json TEXT NOT NULL DEFAULT '{}',
    issuer_seed_enc TEXT NOT NULL,
    escrow_seed_enc TEXT NOT NULL,
    amm_create_hash TEXT,
    token_id TEXT,
    error TEXT,
    filled_at INTEGER,
    launched_at INTEGER,
    refunded_at INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_presales_network_created ON presales(network, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_presales_status ON presales(status);

  CREATE TABLE IF NOT EXISTS presale_contributions (
    id TEXT PRIMARY KEY,
    presale_id TEXT NOT NULL,
    network TEXT NOT NULL,
    telegram_user_id TEXT,
    address TEXT NOT NULL,
    drops TEXT NOT NULL,
    tokens TEXT,
    status TEXT NOT NULL DEFAULT 'confirmed',
    trust_tx_hash TEXT,
    contribute_tx_hash TEXT,
    token_tx_hash TEXT,
    token_error TEXT,
    token_failures INTEGER NOT NULL DEFAULT 0,
    refund_tx_hash TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_presale_contrib_presale ON presale_contributions(presale_id);
  CREATE INDEX IF NOT EXISTS idx_presale_contrib_user ON presale_contributions(telegram_user_id, network);

  CREATE TABLE IF NOT EXISTS price_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    network TEXT NOT NULL,
    issuer TEXT NOT NULL,
    ts INTEGER NOT NULL,
    price TEXT NOT NULL,
    liquidity_drops TEXT NOT NULL DEFAULT '0',
    token_reserve TEXT NOT NULL DEFAULT '0'
  );
  CREATE INDEX IF NOT EXISTS idx_price_snapshots_token ON price_snapshots(network, issuer, ts);

  CREATE TABLE IF NOT EXISTS farm_campaigns (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    issuer TEXT NOT NULL,
    currency_code TEXT NOT NULL,
    reward_currency TEXT NOT NULL,
    reward_issuer TEXT NOT NULL,
    reward_budget_micros TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    last_sync_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS farm_accounts (
    campaign_id TEXT NOT NULL,
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    lp_micros TEXT NOT NULL DEFAULT '0',
    pending_micros TEXT NOT NULL DEFAULT '0',
    claimed_micros TEXT NOT NULL DEFAULT '0',
    registered_at INTEGER NOT NULL,
    last_synced_at INTEGER NOT NULL,
    PRIMARY KEY (campaign_id, address),
    FOREIGN KEY (campaign_id) REFERENCES farm_campaigns(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS farm_claims (
    id TEXT PRIMARY KEY,
    campaign_id TEXT NOT NULL,
    network TEXT NOT NULL,
    address TEXT NOT NULL,
    amount_micros TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    tx_hash TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_farm_claims_account ON farm_claims(campaign_id, address, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_farm_claims_status ON farm_claims(status, created_at);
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
// Presale dev escrows are created by the issuer and sent to the dev wallet.
ensureColumn('dev_escrows', 'destination', "TEXT NOT NULL DEFAULT ''");
ensureColumn('bot_wallets', 'protected_seed', "TEXT NOT NULL DEFAULT ''");
ensureColumn('presales', 'funding_json', "TEXT NOT NULL DEFAULT '{}'");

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

export function updateTokenLaunchInfo(id, { txs, ammCreateHash, lpTokenCurrency, lpTokenIssuer }) {
  const current = db.prepare('SELECT * FROM tokens WHERE id = ?').get(id);
  if (!current) return null;
  db.prepare(
    'UPDATE tokens SET txs_json = ?, amm_create_hash = ?, lp_token_currency = ?, lp_token_issuer = ?, updated_at = ? WHERE id = ?',
  ).run(
    JSON.stringify(txs ?? {}),
    ammCreateHash ?? current.amm_create_hash,
    lpTokenCurrency ?? current.lp_token_currency,
    lpTokenIssuer ?? current.lp_token_issuer,
    new Date().toISOString(),
    id,
  );
  return getTokenById(id);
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

export function getDevEarningByTxHash(network, txHash) {
  return db.prepare('SELECT * FROM dev_earnings WHERE network = ? AND tx_hash = ?').get(network, txHash) ?? null;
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
      id, network, token_id, telegram_user_id, owner, destination, issuer, currency_code, ticker, amount,
      finish_after, cancel_after, begin_at, sequence, create_tx_hash, status, finish_tx_hash, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    escrow.id,
    escrow.network,
    escrow.tokenId ?? null,
    escrow.telegramUserId ?? null,
    escrow.owner,
    escrow.destination ?? escrow.owner,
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
        .prepare(
          "SELECT * FROM dev_escrows WHERE (owner = ? OR destination = ?) AND network = ? ORDER BY created_at DESC LIMIT 100",
        )
        .all(owner, owner, network)
    : db
        .prepare('SELECT * FROM dev_escrows WHERE owner = ? OR destination = ? ORDER BY created_at DESC LIMIT 100')
        .all(owner, owner);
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

/* ---------- Presales ---------- */

const PRESALE_COLUMNS = [
  'owner',
  'telegram_user_id',
  'status',
  'raised_drops',
  'starts_at',
  'ends_at',
  'launch_at',
  'milestones',
  'fee_tx_hash',
  'txs_json',
  'amm_create_hash',
  'token_id',
  'error',
  'filled_at',
  'launched_at',
  'refunded_at',
  'updated_at',
];

const PRESALE_CONTRIB_COLUMNS = [
  'tokens',
  'status',
  'trust_tx_hash',
  'contribute_tx_hash',
  'token_tx_hash',
  'token_error',
  'token_failures',
  'refund_tx_hash',
  'error',
  'updated_at',
];

export function rowToPresale(row) {
  if (!row) return null;
  let txs = {};
  let funding = {};
  try {
    txs = JSON.parse(row.txs_json || '{}');
  } catch {
    txs = {};
  }
  try {
    funding = JSON.parse(row.funding_json || '{}');
  } catch {
    funding = {};
  }
  return {
    id: row.id,
    network: row.network,
    owner: row.owner,
    telegramUserId: row.telegram_user_id ?? null,
    issuer: row.issuer,
    escrow: row.escrow,
    currencyCode: row.currency_code,
    name: row.name,
    ticker: row.ticker,
    description: row.description ?? '',
    logoUrl: row.logo_url ?? null,
    website: row.website ?? null,
    twitter: row.twitter ?? null,
    telegram: row.telegram ?? null,
    supply: row.supply,
    devPercent: Number(row.dev_percent ?? 0),
    investorPercent: Number(row.investor_percent ?? 0),
    lpPercent: Number(row.lp_percent ?? 0),
    devTokens: row.dev_tokens ?? '0',
    investorTokens: row.investor_tokens ?? '0',
    lpTokens: row.lp_tokens ?? '0',
    goalDrops: row.goal_drops,
    softCapDrops: row.soft_cap_drops,
    raisedDrops: row.raised_drops ?? '0',
    durationHours: Number(row.duration_hours),
    devLockDays: Number(row.dev_lock_days),
    tradingFee: Number(row.trading_fee ?? 300),
    startsAt: row.starts_at == null ? null : Number(row.starts_at),
    endsAt: row.ends_at == null ? null : Number(row.ends_at),
    launchAt: row.launch_at == null ? null : Number(row.launch_at),
    status: row.status,
    milestones: row.milestones ?? '',
    feeDrops: row.fee_drops ?? '0',
    feeAddress: row.fee_address ?? null,
    feeTxHash: row.fee_tx_hash ?? null,
    txs,
    funding,
    issuerSeedEnc: row.issuer_seed_enc,
    escrowSeedEnc: row.escrow_seed_enc,
    ammCreateHash: row.amm_create_hash ?? null,
    tokenId: row.token_id ?? null,
    error: row.error ?? null,
    filledAt: row.filled_at == null ? null : Number(row.filled_at),
    launchedAt: row.launched_at == null ? null : Number(row.launched_at),
    refundedAt: row.refunded_at == null ? null : Number(row.refunded_at),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function insertPresale(presale) {
  const now = presale.createdAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO presales (
      id, network, owner, telegram_user_id, issuer, escrow, currency_code, name, ticker, description,
      logo_url, website, twitter, telegram, supply, dev_percent, investor_percent, lp_percent,
      dev_tokens, investor_tokens, lp_tokens, goal_drops, soft_cap_drops, raised_drops,
      duration_hours, dev_lock_days, trading_fee, starts_at, ends_at, launch_at, status, milestones,
      fee_drops, fee_address, fee_tx_hash, txs_json, funding_json, issuer_seed_enc, escrow_seed_enc,
      amm_create_hash, token_id, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    presale.id,
    presale.network,
    presale.owner,
    presale.telegramUserId ?? null,
    presale.issuer,
    presale.escrow,
    presale.currencyCode,
    presale.name,
    presale.ticker,
    presale.description ?? '',
    presale.logoUrl ?? null,
    presale.website ?? null,
    presale.twitter ?? null,
    presale.telegram ?? null,
    presale.supply,
    Number(presale.devPercent ?? 0),
    Number(presale.investorPercent),
    Number(presale.lpPercent),
    presale.devTokens ?? '0',
    presale.investorTokens ?? '0',
    presale.lpTokens ?? '0',
    String(presale.goalDrops),
    String(presale.softCapDrops),
    String(presale.raisedDrops ?? '0'),
    Number(presale.durationHours),
    Number(presale.devLockDays),
    Number(presale.tradingFee ?? 300),
    presale.startsAt ?? null,
    presale.endsAt ?? null,
    presale.launchAt ?? null,
    presale.status ?? 'draft',
    presale.milestones ?? '',
    String(presale.feeDrops ?? '0'),
    presale.feeAddress ?? null,
    presale.feeTxHash ?? null,
    JSON.stringify(presale.txs ?? {}),
    JSON.stringify(presale.funding ?? {}),
    presale.issuerSeedEnc,
    presale.escrowSeedEnc,
    presale.ammCreateHash ?? null,
    presale.tokenId ?? null,
    presale.error ?? null,
    presale.createdAt ?? now,
    presale.updatedAt ?? now,
  );
  return getPresale(presale.id);
}

export function getPresale(id) {
  return rowToPresale(db.prepare('SELECT * FROM presales WHERE id = ?').get(id));
}

export function updatePresale(id, fields) {
  const current = getPresale(id);
  if (!current) return null;
  const keys = Object.keys(fields).filter((key) => PRESALE_COLUMNS.includes(key));
  if (!keys.length) return current;
  const assignments = keys.map((key) => `${key} = ?`).join(', ');
  const values = keys.map((key) => {
    const value = fields[key];
    if (key === 'txs_json') return JSON.stringify(value ?? {});
    return value === undefined ? null : value;
  });
  db.prepare(`UPDATE presales SET ${assignments}, updated_at = ? WHERE id = ?`).run(
    ...values,
    new Date().toISOString(),
    id,
  );
  return getPresale(id);
}

export function listPresales({ network, statuses, includeDrafts = false, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (network) {
    where.push('network = ?');
    params.push(network);
  }
  if (Array.isArray(statuses) && statuses.length) {
    where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  } else if (!includeDrafts) {
    where.push("status != 'draft'");
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM presales ${clause} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, Number(limit));
  return rows.map(rowToPresale);
}

export function presaleStats(network) {
  const row = network
    ? db
        .prepare(
          `SELECT
            COALESCE(SUM(CASE WHEN status IN ('live', 'filled', 'launching', 'launched') THEN CAST(raised_drops AS INTEGER) ELSE 0 END), 0) AS raised,
            COALESCE(SUM(CASE WHEN status = 'launched' THEN 1 ELSE 0 END), 0) AS launched,
            COALESCE(SUM(CASE WHEN status IN ('live', 'filled', 'launching') THEN 1 ELSE 0 END), 0) AS active,
            COUNT(*) AS total
           FROM presales WHERE network = ? AND status != 'draft'`,
        )
        .get(network)
    : db
        .prepare(
          `SELECT
            COALESCE(SUM(CASE WHEN status IN ('live', 'filled', 'launching', 'launched') THEN CAST(raised_drops AS INTEGER) ELSE 0 END), 0) AS raised,
            COALESCE(SUM(CASE WHEN status = 'launched' THEN 1 ELSE 0 END), 0) AS launched,
            COALESCE(SUM(CASE WHEN status IN ('live', 'filled', 'launching') THEN 1 ELSE 0 END), 0) AS active,
            COUNT(*) AS total
           FROM presales WHERE status != 'draft'`,
        )
        .get();
  return {
    xrpRaisedDrops: String(row?.raised ?? 0),
    xrpRaised: (Number(row?.raised ?? 0) / 1_000_000).toString(),
    presalesLaunched: Number(row?.launched ?? 0),
    presalesActive: Number(row?.active ?? 0),
    presalesTotal: Number(row?.total ?? 0),
  };
}

export function insertPresaleContribution(contribution) {
  const now = contribution.createdAt ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO presale_contributions (
      id, presale_id, network, telegram_user_id, address, drops, tokens, status,
      trust_tx_hash, contribute_tx_hash, token_tx_hash, refund_tx_hash, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    contribution.id,
    contribution.presaleId,
    contribution.network,
    contribution.telegramUserId ?? null,
    contribution.address,
    String(contribution.drops),
    contribution.tokens ?? null,
    contribution.status ?? 'confirmed',
    contribution.trustTxHash ?? null,
    contribution.contributeTxHash ?? null,
    contribution.tokenTxHash ?? null,
    contribution.refundTxHash ?? null,
    contribution.error ?? null,
    contribution.createdAt ?? now,
    contribution.updatedAt ?? now,
  );
  return getPresaleContribution(contribution.id);
}

export function getPresaleContribution(id) {
  return db.prepare('SELECT * FROM presale_contributions WHERE id = ?').get(id) ?? null;
}

export function listPresaleContributions(presaleId) {
  return db
    .prepare('SELECT * FROM presale_contributions WHERE presale_id = ? ORDER BY created_at ASC')
    .all(presaleId);
}

export function listPresaleContributionsByUser(telegramUserId, network, limit = 50) {
  return db
    .prepare(
      'SELECT * FROM presale_contributions WHERE telegram_user_id = ? AND network = ? ORDER BY created_at DESC LIMIT ?',
    )
    .all(String(telegramUserId), network, Number(limit));
}

export function updatePresaleContribution(id, fields) {
  const keys = Object.keys(fields).filter((key) => PRESALE_CONTRIB_COLUMNS.includes(key));
  if (!keys.length) return getPresaleContribution(id);
  const assignments = keys.map((key) => `${key} = ?`).join(', ');
  db.prepare(`UPDATE presale_contributions SET ${assignments}, updated_at = ? WHERE id = ?`).run(
    ...keys.map((key) => (fields[key] === undefined ? null : fields[key])),
    new Date().toISOString(),
    id,
  );
  return getPresaleContribution(id);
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

/* ---------- Price snapshots (market charts) ---------- */

export function insertPriceSnapshot({ network, issuer, ts, price, liquidityDrops, tokenReserve }) {
  db.prepare(
    `INSERT INTO price_snapshots (network, issuer, ts, price, liquidity_drops, token_reserve)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(network, issuer, ts, String(price), String(liquidityDrops ?? '0'), String(tokenReserve ?? '0'));
}

/** Snapshots for one token, oldest first. */
export function listPriceSnapshots(network, issuer, sinceTs) {
  return db
    .prepare(
      'SELECT ts, price, liquidity_drops, token_reserve FROM price_snapshots WHERE network = ? AND issuer = ? AND ts >= ? ORDER BY ts ASC',
    )
    .all(network, issuer, sinceTs);
}

export function getLatestPriceSnapshotTs(network, issuer) {
  const row = db
    .prepare('SELECT MAX(ts) AS ts FROM price_snapshots WHERE network = ? AND issuer = ?')
    .get(network, issuer);
  return row && row.ts !== null && row.ts !== undefined ? Number(row.ts) : null;
}

export function prunePriceSnapshots(beforeTs) {
  db.prepare('DELETE FROM price_snapshots WHERE ts < ?').run(beforeTs);
}

/* ---------- Farming rewards ---------- */

function withImmediateTransaction(task) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = task();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback errors */
    }
    throw error;
  }
}

export function getFarmCampaign(id) {
  return db.prepare('SELECT * FROM farm_campaigns WHERE id = ?').get(id) ?? null;
}

export function insertFarmCampaign(row) {
  db.prepare(
    `INSERT INTO farm_campaigns (
      id, network, issuer, currency_code, reward_currency, reward_issuer,
      reward_budget_micros, starts_at, ends_at, last_sync_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.network,
    row.issuer,
    row.currencyCode,
    row.rewardCurrency,
    row.rewardIssuer,
    row.rewardBudgetMicros,
    row.startsAt,
    row.endsAt,
    row.lastSyncAt,
    row.createdAt,
  );
  return getFarmCampaign(row.id);
}

export function updateFarmCampaignLastSync(id, lastSyncAt) {
  db.prepare('UPDATE farm_campaigns SET last_sync_at = ? WHERE id = ?').run(lastSyncAt, id);
}

export function updateFarmCampaignSchedule(id, { rewardBudgetMicros, endsAt }) {
  db.prepare(
    'UPDATE farm_campaigns SET reward_budget_micros = ?, ends_at = ? WHERE id = ?',
  ).run(rewardBudgetMicros, endsAt, id);
}

export function listFarmAccounts(campaignId) {
  return db
    .prepare('SELECT * FROM farm_accounts WHERE campaign_id = ? ORDER BY registered_at ASC')
    .all(campaignId);
}

export function getFarmAccount(campaignId, address) {
  return (
    db
      .prepare('SELECT * FROM farm_accounts WHERE campaign_id = ? AND address = ?')
      .get(campaignId, address) ?? null
  );
}

export function insertFarmAccount(row) {
  db.prepare(
    `INSERT INTO farm_accounts (
      campaign_id, network, address, lp_micros, pending_micros, claimed_micros,
      registered_at, last_synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.campaignId,
    row.network,
    row.address,
    row.lpMicros,
    row.pendingMicros,
    row.claimedMicros,
    row.registeredAt,
    row.lastSyncedAt,
  );
  return getFarmAccount(row.campaignId, row.address);
}

export function applyFarmSync({ campaignId, now, updates }) {
  withImmediateTransaction(() => {
    const update = db.prepare(
      `UPDATE farm_accounts
          SET lp_micros = ?, pending_micros = ?, last_synced_at = ?
        WHERE campaign_id = ? AND address = ?`,
    );
    for (const item of updates) {
      update.run(
        String(item.lpMicros),
        String(item.pendingMicros),
        item.lastSyncedAt,
        campaignId,
        item.address,
      );
    }
    db.prepare('UPDATE farm_campaigns SET last_sync_at = ? WHERE id = ?').run(now, campaignId);
  });
}

export function getFarmClaim(id) {
  return db.prepare('SELECT * FROM farm_claims WHERE id = ?').get(id) ?? null;
}

export function listFarmClaims(campaignId, address, limit = 8) {
  return db
    .prepare(
      `SELECT * FROM farm_claims
        WHERE campaign_id = ? AND address = ?
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(campaignId, address, limit);
}

export function listPendingFarmClaims(campaignId, address) {
  if (address) {
    return db
      .prepare(
        `SELECT * FROM farm_claims
          WHERE campaign_id = ? AND address = ? AND status = 'pending'
          ORDER BY created_at ASC`,
      )
      .all(campaignId, address);
  }
  return db
    .prepare(
      `SELECT * FROM farm_claims
        WHERE campaign_id = ? AND status = 'pending'
        ORDER BY created_at ASC`,
    )
    .all(campaignId);
}

/** Take rewards out of an account's claimable balance before paying them. */
export function reserveFarmClaim({ id, campaignId, network, address, amountMicros, createdAt }) {
  return withImmediateTransaction(() => {
    const account = getFarmAccount(campaignId, address);
    if (!account) return { error: 'not_registered' };
    const pending = BigInt(account.pending_micros);
    const amount = BigInt(amountMicros);
    if (pending < amount) return { error: 'insufficient', pendingMicros: pending.toString() };
    db.prepare(
      'UPDATE farm_accounts SET pending_micros = ? WHERE campaign_id = ? AND address = ?',
    ).run(String(pending - amount), campaignId, address);
    db.prepare(
      `INSERT INTO farm_claims (
        id, campaign_id, network, address, amount_micros, status, tx_hash, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
    ).run(id, campaignId, network, address, String(amount), createdAt, createdAt);
    return { claim: getFarmClaim(id) };
  });
}

/** Finish a reserved claim. A pending update only stores its transaction hash. */
export function finishFarmClaim(id, { status, txHash, error, updatedAt }) {
  if (!['pending', 'paid', 'failed'].includes(status)) {
    throw new Error(`Unknown farm claim status: ${status}`);
  }
  return withImmediateTransaction(() => {
    const claim = getFarmClaim(id);
    if (!claim || claim.status !== 'pending') return claim;

    if (status === 'paid' || status === 'failed') {
      const account = getFarmAccount(claim.campaign_id, claim.address);
      if (account) {
        const amount = BigInt(claim.amount_micros);
        if (status === 'paid') {
          const claimed = BigInt(account.claimed_micros) + amount;
          db.prepare(
            'UPDATE farm_accounts SET claimed_micros = ? WHERE campaign_id = ? AND address = ?',
          ).run(String(claimed), claim.campaign_id, claim.address);
        } else {
          const pending = BigInt(account.pending_micros) + amount;
          db.prepare(
            'UPDATE farm_accounts SET pending_micros = ? WHERE campaign_id = ? AND address = ?',
          ).run(String(pending), claim.campaign_id, claim.address);
        }
      }
    }

    db.prepare(
      `UPDATE farm_claims
          SET status = ?, tx_hash = ?, error = ?, updated_at = ?
        WHERE id = ?`,
    ).run(status, txHash ?? claim.tx_hash ?? null, error ?? null, updatedAt, id);
    return getFarmClaim(id);
  });
}
