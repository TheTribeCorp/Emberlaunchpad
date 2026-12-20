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
  if (!TOML_REGISTRY_ENABLED) return;
  let done = 0;
  for (const token of listTokens()) {
    try {
      await syncTokenToRegistry(token);
      done += 1;
    } catch (error) {
      console.warn(`[registry] could not sync $${token.ticker}:`, error?.message ?? error);
    }
  }
  console.log(`[registry] synced ${done} token(s) to https://${LAUNCH_DOMAIN}/.well-known/xrp-ledger.toml`);
}
