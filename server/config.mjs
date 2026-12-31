import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

export const NETWORKS = JSON.parse(
  fs.readFileSync(path.join(here, '../shared/networks.json'), 'utf8'),
);
export const NETWORK_MAP = Object.fromEntries(NETWORKS.map((n) => [n.key, n]));

export const FEES = JSON.parse(
  fs.readFileSync(path.join(here, '../shared/fees.json'), 'utf8'),
);
export const LAUNCH_FEE_PERCENT = Number(FEES.launchFeePercent);
export const DEV_TRADE_FEE_PERCENT = Number(FEES.devTradeFeePercent ?? 0.5);
export const MAX_TRADING_FEE_PERCENT = Number(FEES.maxTradingFeePercent ?? 1);

/* ---------- Presale launch ---------- */

/** Flat XRP service fee to make a presale live. */
export const PRESALE_FEE_DROPS = BigInt(Math.round(Number(FEES.presaleFeeXrp ?? 2) * 1_000_000));
export const PRESALE_MAX_DEV_PERCENT = Number(FEES.presaleMaxDevPercent ?? 50);
/** Allowed dev lock times in days, counted from the moment the token goes live. */
export const PRESALE_LOCK_DAYS = (Array.isArray(FEES.presaleDevLockDays) ? FEES.presaleDevLockDays : [14, 30])
  .map((value) => Number(value))
  .filter((value) => Number.isInteger(value) && value > 0);
export const PRESALE_GO_LIVE_DELAY_SECONDS = Number(FEES.presaleGoLiveDelaySeconds ?? 3600);
export const PRESALE_MIN_GOAL_XRP = Number(FEES.presaleMinGoalXrp ?? 10);
export const PRESALE_MAX_GOAL_XRP = Number(FEES.presaleMaxGoalXrp ?? 1_000_000_000);
export const PRESALE_MIN_DURATION_HOURS = Number(FEES.presaleMinDurationHours ?? 1);
export const PRESALE_MAX_DURATION_HOURS = Number(FEES.presaleMaxDurationHours ?? 720);
export const PRESALE_MILESTONES = (Array.isArray(FEES.presaleMilestones) ? FEES.presaleMilestones : [25, 50, 100])
  .map((value) => Number(value))
  .filter((value) => Number.isFinite(value) && value > 0);
export const PRESALE_MIN_CONTRIBUTION_DROPS = BigInt(
  Math.round(Number(FEES.presaleMinContributionXrp ?? 0.1) * 1_000_000),
);

export const BLACKHOLE_ADDRESS = 'rrrrrrrrrrrrrrrrrrrrBZbvji';
export const LSF_DISABLE_MASTER = 0x00100000;
export const LSF_ALLOW_TRUST_LINE_LOCKING = 0x40000000;

export const MIN_LIQUIDITY_XRP = 10;
export const MAX_LIQUIDITY_XRP = 1_000_000_000;
export const MIN_SUPPLY = 1n;
export const MAX_SUPPLY = 1_000_000_000_000_000n;

// Use the persistent /data folder when it exists (Docker and FadeHost).
export const DB_PATH =
  process.env.EMBER_DB_PATH ??
  (fs.existsSync('/data') ? '/data/ember.sqlite' : path.join(here, 'data', 'ember.sqlite'));

/**
 * Launchpad domain written to the issuer account's on-ledger Domain field.
 * Set EMBER_LAUNCH_DOMAIN=yourdomain.com. Leave it empty to skip the step.
 */
export function normalizeLaunchDomain(raw) {
  let value = String(raw ?? '').trim().toLowerCase();
  if (!value) return '';
  value = value.replace(/^https?:\/\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(value)) {
    throw new Error(
      'EMBER_LAUNCH_DOMAIN must be a domain name, for example emberlaunchpad.com.',
    );
  }
  if (Buffer.byteLength(value, 'utf8') > 255) {
    throw new Error('EMBER_LAUNCH_DOMAIN is too long. Use 255 bytes or less.');
  }
  return value;
}

export const LAUNCH_DOMAIN = normalizeLaunchDomain(process.env.EMBER_LAUNCH_DOMAIN);

export function domainToHex(domain) {
  return Buffer.from(domain, 'utf8').toString('hex').toUpperCase();
}

export const AUTH_STATEMENTS = {
  launch: 'Authorize Ember to register this token launch in its public registry.',
  edit: "Authorize Ember to update this token's public metadata.",
  escrow: 'Authorize Ember to record this token escrow in your escrow list.',
  farm: 'Authorize Ember to register this wallet for farming rewards and send claims to it.',
};

export const TX_KEYS = [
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
];

export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function tierMaxDevPercent(liquidityXrp) {
  if (!Number.isFinite(liquidityXrp) || liquidityXrp < MIN_LIQUIDITY_XRP) return 0;
  return 90;
}

/** The launch fee in drops: LAUNCH_FEE_PERCENT of the XRP added to the AMM pool. Rounds up to a whole drop. */
export function launchFeeDrops(liquidityDrops) {
  return (BigInt(liquidityDrops) * BigInt(LAUNCH_FEE_PERCENT) + 99n) / 100n;
}

/** Format drops as a plain XRP decimal string, without trailing zeros. */
export function dropsToXrpString(drops) {
  const value = BigInt(drops);
  const whole = value / 1_000_000n;
  const frac = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Turn a display ticker into the 3-char or 40-char hex currency code XRPL expects. */
export function tickerToCurrency(ticker) {
  if (/^[A-Z]{3}$/.test(ticker) && ticker !== 'XRP') return ticker;
  return Buffer.from(ticker, 'utf8').toString('hex').toUpperCase().padEnd(40, '0');
}

export function isAddress(value) {
  return typeof value === 'string' && /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(value);
}

export function isValidHash(value) {
  return typeof value === 'string' && /^[A-Fa-f0-9]{64}$/.test(value);
}

export function isNetwork(value) {
  return typeof value === 'string' && Object.hasOwn(NETWORK_MAP, value);
}

export function parseLiquidity(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  const drops = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  const xrp = Number(raw);
  if (xrp < MIN_LIQUIDITY_XRP || xrp > MAX_LIQUIDITY_XRP) return null;
  return { raw, drops, xrp };
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n/g, '\n').trim().slice(0, max);
}

export function normalizeUrl(value, { allowBare = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new ApiError(400, 'Link must be text.');
  let raw = value.trim();
  if (raw.length > 240) throw new ApiError(400, 'Link is too long.');
  if (allowBare && /^@?[A-Za-z0-9_]{1,32}$/.test(raw)) {
    return `${allowBare}${raw.replace(/^@/, '')}`;
  }
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ApiError(400, `"${value}" is not a valid link.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError(400, 'Only http and https links are allowed.');
  }
  if (!parsed.hostname.includes('.')) throw new ApiError(400, `"${value}" is not a valid link.`);
  return parsed.toString();
}

export function normalizeTokenMeta(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => Object.hasOwn(body, key);

  if (!partial || has('name')) {
    const name = cleanText(body.name, 60);
    if (name.length < 1 || name.length > 40) {
      throw new ApiError(400, 'Token name must be 1 to 40 characters.');
    }
    out.name = name;
  }

  if (has('description')) {
    const description = cleanText(body.description, 400);
    if (description.length > 280) {
      throw new ApiError(400, 'Description must be 280 characters or less.');
    }
    out.description = description;
  } else if (!partial) {
    out.description = '';
  }

  if (has('logoUrl')) {
    const raw = body.logoUrl;
    if (raw === null || raw === undefined || raw === '') {
      out.logoUrl = null;
    } else if (typeof raw === 'string' && /^\/api\/assets\/[a-f0-9-]{36}$/i.test(raw)) {
      out.logoUrl = raw;
    } else if (typeof raw === 'string' && /^https?:\/\//i.test(raw) && raw.length <= 500) {
      out.logoUrl = normalizeUrl(raw);
    } else {
      throw new ApiError(400, 'Logo must be an uploaded image.');
    }
  } else if (!partial) {
    out.logoUrl = null;
  }

  if (!partial || has('website')) {
    out.website = normalizeUrl(body.website);
  }
  if (!partial || has('twitter')) {
    out.twitter = normalizeUrl(body.twitter, { allowBare: 'https://x.com/' });
  }
  if (!partial || has('telegram')) {
    out.telegram = normalizeUrl(body.telegram, { allowBare: 'https://t.me/' });
  }

  return out;
}
