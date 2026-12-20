/**
 * Sync launched tokens to the Ember Launchpad xrp-ledger.toml Worker.
 *
 * Enabled when EMBER_LAUNCH_DOMAIN and EMBER_TOML_SYNC_KEY are set.
 * Set EMBER_TOML_SYNC=off to turn it off (used by tests).
 * Errors are logged and never stop a launch or an edit.
 */
import { LAUNCH_DOMAIN } from './config.mjs';
import { getAsset, listTokens } from './db.mjs';

const SYNC_KEY = (process.env.EMBER_TOML_SYNC_KEY ?? '').trim();
const SYNC_OFF = (process.env.EMBER_TOML_SYNC ?? '').trim().toLowerCase() === 'off';

export const TOML_REGISTRY_ENABLED = Boolean(LAUNCH_DOMAIN && SYNC_KEY && !SYNC_OFF);

function buildPayload(token) {
  const payload = {
    token: {
      network: token.network,
      issuer: token.issuer,
      currencyCode: token.currencyCode,
      name: token.name,
      ticker: token.ticker,
      description: token.description ?? '',
      website: token.website ?? null,
      twitter: token.twitter ?? null,
      telegram: token.telegram ?? null,
      createdAt: token.createdAt,
    },
    logo: null,
    logoExternal: null,
  };
  if (token.logoUrl?.startsWith('/api/assets/')) {
    const asset = getAsset(token.logoUrl.slice('/api/assets/'.length));
    if (asset?.data) {
      payload.logo = { mime: asset.mime, base64: Buffer.from(asset.data).toString('base64') };
    }
  } else if (/^https:\/\//.test(token.logoUrl ?? '')) {
    payload.logoExternal = token.logoUrl;
  }
  return payload;
}

/** Send one token to the Worker. Throws on failure. */
export async function syncTokenToRegistry(token) {
  if (!TOML_REGISTRY_ENABLED) return false;
  const response = await fetch(`https://${LAUNCH_DOMAIN}/api/registry/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${SYNC_KEY}`,
    },
    body: JSON.stringify(buildPayload(token)),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }
  return true;
}

/** Best-effort sync. Never throws. */
export function syncTokenToRegistrySafe(token, context = 'token') {
  if (!TOML_REGISTRY_ENABLED) return;
  void syncTokenToRegistry(token).catch((error) => {
    console.warn(`[registry] could not sync ${context}:`, error?.message ?? error);
  });
}

/** Sync every stored token. Used at startup to fill a new Worker. */
export async function syncAllTokensToRegistry() {
  if (!TOML_REGISTRY_ENABLED) return { total: 0, done: 0 };
  let done = 0;
  const tokens = listTokens();
  for (const token of tokens) {
    try {
      await syncTokenToRegistry(token);
      done += 1;
    } catch (error) {
      console.warn(`[registry] could not sync $${token.ticker}:`, error?.message ?? error);
    }
  }
  console.log(`[registry] synced ${done}/${tokens.length} token(s) to https://${LAUNCH_DOMAIN}/.well-known/xrp-ledger.toml`);
  return { total: tokens.length, done };
}

/** Tokens the Worker knows about, as network:issuer keys. */
async function fetchRegistryKeys() {
  const response = await fetch(`https://${LAUNCH_DOMAIN}/api/registry/tokens`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  const keys = new Set();
  for (const item of Array.isArray(body?.tokens) ? body.tokens : []) {
    keys.add(`${item.network}:${item.issuer}`);
  }
  return keys;
}

/**
 * Send only the tokens that the Worker does not list yet.
 * Runs on a timer, so a failed startup sync (network error, wrong key that is
 * fixed later) repairs itself without a bot restart.
 */
export async function syncMissingTokensToRegistry() {
  if (!TOML_REGISTRY_ENABLED) return { missing: 0, synced: 0 };
  const tokens = listTokens();
  if (!tokens.length) return { missing: 0, synced: 0 };
  const listed = await fetchRegistryKeys();
  let missing = 0;
  let synced = 0;
  for (const token of tokens) {
    if (listed.has(`${token.network}:${token.issuer}`)) continue;
    missing += 1;
    try {
      await syncTokenToRegistry(token);
      synced += 1;
    } catch (error) {
      console.warn(`[registry] could not sync $${token.ticker}:`, error?.message ?? error);
    }
  }
  if (missing > 0) {
    console.log(`[registry] synced ${synced}/${missing} missing token(s) to https://${LAUNCH_DOMAIN}/.well-known/xrp-ledger.toml`);
  }
  return { missing, synced };
}
