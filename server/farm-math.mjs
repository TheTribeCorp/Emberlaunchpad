/** Integer reward math. One "micro" is 0.000001 token. */

export const MICROS_PER_TOKEN = 1_000_000n;

/** Parse a non-negative decimal token string with up to 6 decimals into micros. */
export function parseTokenToMicros(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim().replace(/,/g, '');
  if (!/^\d{1,15}(\.\d{1,6})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * MICROS_PER_TOKEN + BigInt(frac.padEnd(6, '0'));
}

/** Plain decimal string for a non-negative micro amount. */
export function microsToTokenString(micros) {
  const value = micros < 0n ? 0n : micros;
  const whole = value / MICROS_PER_TOKEN;
  const frac = (value % MICROS_PER_TOKEN).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Format micros for an XRPL issued-currency Amount (at most 16 significant digits). */
export function microsToIssuedValue(micros) {
  const value = micros < 0n ? 0n : micros;
  const whole = (value / MICROS_PER_TOKEN).toString();
  const frac = (value % MICROS_PER_TOKEN).toString().padStart(6, '0');
  const significantWhole = whole.replace(/^0+/, '').length;
  const room = Math.max(0, 16 - significantWhole);
  const kept = frac.slice(0, Math.min(6, room)).replace(/0+$/, '');
  return kept ? `${whole}.${kept}` : whole;
}

/**
 * Split one sync interval's reward among LP balances that were held for the
 * whole interval. Each account earns in proportion to min(start, end) LP.
 * The full interval reward is used when at least one account is eligible.
 *
 * @param {object} input
 * @param {number} input.elapsedMs Active campaign time in this interval.
 * @param {number} input.durationMs Total campaign length.
 * @param {bigint} input.budgetMicros Total campaign reward budget.
 * @param {Array<{address: string, balanceMicros: bigint}>} input.eligible
 * @returns {Map<string, bigint>}
 */
export function allocateInterval({ elapsedMs, durationMs, budgetMicros, eligible }) {
  const allocations = new Map();
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(durationMs)) return allocations;
  if (elapsedMs <= 0 || durationMs <= 0 || budgetMicros <= 0n) return allocations;

  const activeMs = Math.min(Math.floor(elapsedMs), Math.floor(durationMs));
  if (activeMs <= 0) return allocations;

  const reward = (budgetMicros * BigInt(activeMs)) / BigInt(Math.floor(durationMs));
  if (reward <= 0n) return allocations;

  const rows = [];
  let total = 0n;
  for (const item of eligible) {
    const balance = item.balanceMicros > 0n ? item.balanceMicros : 0n;
    if (balance === 0n) continue;
    rows.push({ address: item.address, balance });
    total += balance;
  }
  if (total === 0n) return allocations;

  let allocated = 0n;
  for (const row of rows) {
    const product = reward * row.balance;
    const amount = product / total;
    allocations.set(row.address, amount);
    row.remainder = product % total;
    allocated += amount;
  }

  // Hand out the few remaining micros by largest fractional remainder.
  let leftover = reward - allocated;
  if (leftover > 0n) {
    rows.sort((a, b) => {
      if (a.remainder === b.remainder) return a.address.localeCompare(b.address);
      return a.remainder > b.remainder ? -1 : 1;
    });
    for (let i = 0; leftover > 0n; i += 1) {
      const row = rows[i % rows.length];
      allocations.set(row.address, (allocations.get(row.address) ?? 0n) + 1n);
      leftover -= 1n;
    }
  }

  return allocations;
}
