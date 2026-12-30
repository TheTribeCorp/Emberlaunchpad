import feesJson from '../../shared/fees.json';
import type { NetworkKey } from './types';

export const LAUNCH_FEE_PERCENT = feesJson.launchFeePercent;
/* Presale (resale) launch */
export const PRESALE_FEE_XRP = feesJson.presaleFeeXrp;
export const PRESALE_MAX_DEV_PERCENT = feesJson.presaleMaxDevPercent;
export const PRESALE_LOCK_DAYS: number[] = feesJson.presaleDevLockDays;
export const PRESALE_GO_LIVE_DELAY_SECONDS = feesJson.presaleGoLiveDelaySeconds;
export const PRESALE_MIN_GOAL_XRP = Number(feesJson.presaleMinGoalXrp);
export const PRESALE_MIN_DURATION_HOURS = feesJson.presaleMinDurationHours;
export const PRESALE_MAX_DURATION_HOURS = feesJson.presaleMaxDurationHours;

/** Presale split: dev gets up to 50%. The rest is split evenly between investors and the pool. */
export function splitPresaleSupply(
  supply: string,
  devPercent: number,
): { dev: bigint; investors: bigint; lp: bigint; investorPercent: number; lpPercent: number } {
  const total = BigInt(supply || '0');
  const pct = Math.max(0, Math.min(PRESALE_MAX_DEV_PERCENT, Math.round(devPercent)));
  const dev = (total * BigInt(pct)) / 100n;
  const remainder = total - dev;
  const lp = remainder / 2n;
  const investors = remainder - lp;
  const remaining = 100 - pct;
  const lpPercent = Math.floor(remaining / 2);
  return { dev, investors, lp, investorPercent: remaining - lpPercent, lpPercent };
}
export const MIN_LIQUIDITY_XRP = 10;
export const MAX_LIQUIDITY_XRP = 1_000_000_000;
export const MAX_SUPPLY = 1_000_000_000_000_000;
export const MIN_SUPPLY = 1;
export const MAX_DEV_PERCENT = 90;

export interface Tier {
  id: 'spark' | 'blaze' | 'inferno';
  name: string;
  min: number;
  max: number | null;
  maxDev: number;
  range: string;
  blurb: string;
}

export const TIERS: Tier[] = [
  {
    id: 'spark',
    name: 'Spark',
    min: 10,
    max: 50,
    maxDev: 90,
    range: '10 – 49.99 XRP',
    blurb: 'A low-cost start, up to 90% dev.',
  },
  {
    id: 'blaze',
    name: 'Blaze',
    min: 50,
    max: 100,
    maxDev: 90,
    range: '50 – 99.99 XRP',
    blurb: 'Deeper liquidity, up to 90% dev.',
  },
  {
    id: 'inferno',
    name: 'Inferno',
    min: 100,
    max: null,
    maxDev: 90,
    range: '100+ XRP',
    blurb: 'Set your own split, up to 90% dev.',
  },
];

export function tierFor(liquidityXrp: number): Tier | null {
  if (!Number.isFinite(liquidityXrp) || liquidityXrp < MIN_LIQUIDITY_XRP) return null;
  if (liquidityXrp < 50) return TIERS[0];
  if (liquidityXrp < 100) return TIERS[1];
  return TIERS[2];
}

export function tierMaxDev(liquidityXrp: number): number {
  return tierFor(liquidityXrp)?.maxDev ?? 0;
}

/** Parse an XRP amount with up to 6 decimals into drops, without floating point. */
export function parseXrpToDrops(value: string | number): bigint | null {
  const raw = String(value).trim();
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export function dropsToXrp(drops: bigint | string): number {
  return Number(drops) / 1_000_000;
}

export function isValidLiquidity(value: string): boolean {
  const drops = parseXrpToDrops(value);
  if (drops === null) return false;
  return drops >= BigInt(MIN_LIQUIDITY_XRP) * 1_000_000n && drops <= BigInt(MAX_LIQUIDITY_XRP) * 1_000_000n;
}

export function splitSupply(supply: string, devPercent: number): { dev: bigint; pool: bigint } {
  const total = BigInt(supply || '0');
  const pct = BigInt(Math.max(0, Math.min(100, Math.round(devPercent))));
  const dev = (total * pct) / 100n;
  return { dev, pool: total - dev };
}

/**
 * Real split of a launched token: dev, AMM pool and any presale investor tokens.
 * Instant launches have no investor share (poolPercent is the rest after dev).
 */
export function splitTokenSupply(
  supply: string,
  devPercent: number,
  poolPercent: number,
): { dev: bigint; pool: bigint; investors: bigint } {
  const total = BigInt(supply || '0');
  const devPct = BigInt(Math.max(0, Math.min(100, Math.round(devPercent))));
  const poolPct = BigInt(Math.max(0, Math.min(100, Math.round(poolPercent))));
  const dev = (total * devPct) / 100n;
  const rest = total - dev > 0n ? total - dev : 0n;
  const rawPool = (total * poolPct) / 100n;
  const pool = rawPool > rest ? rest : rawPool;
  const investors = rest - pool;
  return { dev, pool, investors };
}

export function tickerToCurrency(ticker: string): string {
  const clean = ticker.trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(clean) && clean !== 'XRP') return clean;
  let hex = '';
  for (const byte of new TextEncoder().encode(clean)) hex += byte.toString(16).padStart(2, '0');
  return hex.toUpperCase().padEnd(40, '0');
}

export function validateTicker(value: string): string | null {
  const ticker = value.trim().toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(ticker)) return 'Use 3 to 20 letters or numbers.';
  if (ticker === 'XRP') return 'XRP is reserved and cannot be a ticker.';
  return null;
}

export function validateSupply(value: string): string | null {
  const raw = value.replace(/[,_\s]/g, '');
  if (!/^\d+$/.test(raw)) return 'Enter a whole number.';
  const n = BigInt(raw);
  if (n < BigInt(MIN_SUPPLY)) return 'Supply must be at least 1.';
  if (n > BigInt(MAX_SUPPLY)) return 'Supply can be up to 1 quadrillion.';
  return null;
}

export function normalizeSupply(value: string): string {
  return value.replace(/[,_\s]/g, '').replace(/^0+(?=\d)/, '');
}

/* ---------- Formatting ---------- */

const compactFmt = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 2,
});

const numberFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const preciseFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });

export function formatCompact(value: number | string): string {
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n)) return '0';
  return compactFmt.format(n);
}

export function formatNumber(value: number | string, precise = false): string {
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n)) return '0';
  return (precise ? preciseFmt : numberFmt).format(n);
}

export function formatTokenAmount(value: string | bigint, compact = true): string {
  const raw = value.toString();
  if (!compact) {
    try {
      return BigInt(raw).toLocaleString('en-US');
    } catch {
      return raw;
    }
  }
  return formatCompact(raw);
}

export function formatXrp(value: string | number): string {
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return compactFmt.format(n);
  return preciseFmt.format(n);
}

export function formatPercent(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

export function formatPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 0.01) return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
  if (value >= 0.000001) return value.toLocaleString('en-US', { maximumFractionDigits: 10 });
  return value.toExponential(2);
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function timeAgo(iso: string): string {
  const date = new Date(iso).getTime();
  if (!Number.isFinite(date)) return '';
  const seconds = Math.max(1, Math.floor((Date.now() - date) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return formatDate(iso);
}

export function shortAddress(address: string, start = 6, end = 4): string {
  if (!address || address.length <= start + end + 1) return address;
  return `${address.slice(0, start)}…${address.slice(-end)}`;
}

export function shortHash(hash: string): string {
  if (!hash) return '';
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export function initialsFor(name: string, ticker: string): string {
  const source = (ticker || name || '?').trim();
  return source.slice(0, 3).toUpperCase();
}

const GRADIENTS = [
  ['#ff5a1f', '#ffb224', '#2b0f00'],
  ['#b8f26d', '#2f8f6b', '#07140d'],
  ['#ffcf6b', '#e0472a', '#2a0b04'],
  ['#79d7ff', '#3155d9', '#080f2a'],
  ['#f7a8c4', '#d94a6a', '#260912'],
  ['#f4efe4', '#a89c85', '#15120e'],
];

export function gradientFor(seed: string): [string, string, string] {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return GRADIENTS[hash % GRADIENTS.length] as [string, string, string];
}

/** Launch fee in drops: 20% of the XRP added to the AMM pool. Rounds up to a whole drop. */
export function launchFeeDrops(liquidityDrops: bigint): bigint {
  return (liquidityDrops * BigInt(LAUNCH_FEE_PERCENT) + 99n) / 100n;
}

/** Rough XRP needed for a launch, excluding the launcher wallet's own reserve. Includes the launch fee. */
export function estimateXrpNeeded({
  liquidityXrp,
  devPercent,
  baseDrops = 1_000_000n,
  incDrops = 200_000n,
}: {
  liquidityXrp: string;
  devPercent: number;
  baseDrops?: bigint;
  incDrops?: bigint;
}): {
  liquidityDrops: bigint;
  launchFeeDrops: bigint;
  lockedReserveDrops: bigint;
  devTrustDrops: bigint;
  feeBufferDrops: bigint;
  totalDrops: bigint;
} {
  const liquidityDrops = parseXrpToDrops(liquidityXrp) ?? 0n;
  const feeDrops = launchFeeDrops(liquidityDrops);
  // Two fresh accounts need reserves plus a small funding buffer (0.025 XRP each).
  const lockedReserveDrops = baseDrops * 2n + incDrops * 3n + 50_000n;
  const devTrustDrops = devPercent > 0 ? incDrops : 0n;
  const feeBufferDrops = 75_000n;
  return {
    liquidityDrops,
    launchFeeDrops: feeDrops,
    lockedReserveDrops,
    devTrustDrops,
    feeBufferDrops,
    totalDrops: liquidityDrops + feeDrops + lockedReserveDrops + devTrustDrops + feeBufferDrops,
  };
}

export function networkLabel(network: NetworkKey): string {
  if (network === 'mainnet') return 'Mainnet';
  if (network === 'testnet') return 'Testnet';
  return 'Devnet';
}
