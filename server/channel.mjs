/**
 * Ember listing channel.
 *
 * Posts every token launched on Ember to the public Telegram group
 * @emberlaunchpad (set EMBER_LISTING_CHAT to use another chat). The post has
 * the token logo, total supply, FDV, issuer, dev wallet and market cap.
 */
import { NETWORK_MAP, PRESALE_GO_LIVE_DELAY_SECONDS } from './config.mjs';
import { getAsset, getSetting } from './db.mjs';
import { rpc } from './chain.mjs';

const DEFAULT_CHANNEL = '@emberlaunchpad';

function telegramConfig() {
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const apiBase = (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/$/, '');
  const chat = (process.env.EMBER_LISTING_CHAT ?? '').trim() || DEFAULT_CHANNEL;
  return { token, apiBase, chat };
}

export function listingChatId() {
  return telegramConfig().chat;
}

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

function fmtNumber(value, digits = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function fmtPercentFromUnits(units) {
  const n = Number(units);
  if (!Number.isFinite(n)) return '—';
  return `${Number((n / 1000).toFixed(3))}%`;
}

async function tgCall(token, apiBase, method, payload) {
  const response = await fetch(`${apiBase}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = await response.json().catch(() => null);
  if (response.ok && json?.ok) return json.result;
  const error = new Error(`Telegram ${method} failed: ${json?.description ?? `HTTP ${response.status}`}`);
  error.description = json?.description ?? '';
  throw error;
}

/** XRP price of one token from its AMM pool. Returns null if no pool is found. */
export async function poolPriceXrp(token) {
  const result = await rpc(token.network, 'amm_info', [
    {
      asset: { currency: 'XRP' },
      asset2: { currency: token.currencyCode, issuer: token.issuer },
      ledger_index: 'validated',
    },
  ]);
  const amm = result.amm;
  const xrp = Number(amm?.amount) / 1_000_000;
  const tokens = Number(amm?.amount2?.value);
  if (!Number.isFinite(xrp) || !Number.isFinite(tokens) || tokens <= 0) return null;
  return xrp / tokens;
}

/**
 * Post one token to the listing channel.
 * escrowLockedTokens are dev tokens locked in escrow; they are not in the market cap.
 */
export async function postTokenListing(token, { escrowLockedTokens = 0 } = {}) {
  const { token: botToken, apiBase, chat } = telegramConfig();
  if (!botToken) {
    console.warn('[listing] TELEGRAM_BOT_TOKEN is not set. The channel post was skipped.');
    return { ok: false, skipped: true, chat };
  }
  let priceXrp = null;
  try {
    priceXrp = await poolPriceXrp(token);
  } catch (error) {
    console.warn('[listing] could not read the pool price:', error?.message ?? error);
  }
  const supply = Number(token.supply);
  const locked = Math.max(0, Math.min(Number.isFinite(supply) ? supply : 0, Number(escrowLockedTokens) || 0));
  const circulating = Math.max(0, supply - locked);
  const fdv = priceXrp !== null ? supply * priceXrp : null;
  const marketCap = priceXrp !== null ? circulating * priceXrp : null;
  const networkLabel = NETWORK_MAP[token.network]?.label ?? token.network;
  const ticker = escapeHtml(token.ticker);

  const lines = [
    `<b>$${ticker} — ${escapeHtml(token.name)}</b>`,
    '',
    `Network: <b>${escapeHtml(networkLabel)}</b>`,
    `Total supply: <b>${fmtNumber(supply, 0)}</b>`,
    `FDV: <b>${fdv !== null ? `${fmtNumber(fdv)} XRP` : '—'}</b>`,
    `Market cap: <b>${marketCap !== null ? `${fmtNumber(marketCap)} XRP` : '—'}</b>`,
  ];
  if (priceXrp !== null) lines.push(`Price: ${fmtNumber(priceXrp, 8)} XRP per ${ticker}`);
  if (locked > 0) lines.push(`Locked in escrow: ${fmtNumber(locked, 2)} ${ticker}`);
  lines.push(
    `Issuer: <code>${token.issuer}</code>`,
    `Dev wallet: <code>${token.owner}</code>`,
    `Trading fee: ${fmtPercentFromUnits(token.tradingFee)}`,
    `Dev claim: ${fmtNumber(token.devPercent, 2)}%`,
    `Pool liquidity: ${fmtNumber(token.liquidityXrp)} XRP`,
  );
  if (token.description) lines.push('', escapeHtml(token.description));
  const botUsername = getSetting('bot_username');
  if (botUsername) {
    lines.push('', `Buy and trade in @${escapeHtml(botUsername)} — paste the issuer address (CA).`);
  }
  let text = lines.join('\n');
  if (text.length > 1024) text = `${text.slice(0, 1000).trimEnd()}…`;

  const assetId = token.logoUrl?.startsWith('/api/assets/') ? token.logoUrl.slice('/api/assets/'.length) : null;
  const asset = assetId ? getAsset(assetId) : null;

  const send = async (method, payload) => {
    try {
      return await tgCall(botToken, apiBase, method, payload);
    } catch (error) {
      // If Telegram rejects the HTML, send the same post as plain text.
      if (/parse|entity/i.test(String(error.description ?? ''))) {
        const plain = { ...payload, parse_mode: undefined, [method === 'sendPhoto' ? 'caption' : 'text']: payload.caption ?? payload.text };
        const clean = String(payload.caption ?? payload.text ?? '').replace(/<[^>]+>/g, '');
        plain[method === 'sendPhoto' ? 'caption' : 'text'] = clean;
        return tgCall(botToken, apiBase, method, plain);
      }
      throw error;
    }
  };

  const sendWithRetry = async (method, payload) => {
    const permanent = /chat not found|not enough rights|need administrator rights|CHAT_WRITE_FORBIDDEN|bot was blocked|bot was kicked|unauthorized/i;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await send(method, payload);
      } catch (error) {
        if (attempt >= 3 || permanent.test(String(error.description ?? error.message ?? ''))) {
          console.error(`[listing] ${method} failed after ${attempt} attempt(s):`, error.message);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
  };

  if (asset?.telegram_file_id) {
    await sendWithRetry('sendPhoto', {
      chat_id: chat,
      photo: asset.telegram_file_id,
      caption: text,
      parse_mode: 'HTML',
    });
  } else {
    await sendWithRetry('sendMessage', {
      chat_id: chat,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  }
  return { ok: true, chat };
}

function utcTime(unixSeconds) {
  if (unixSeconds == null) return '—';
  const date = new Date(Number(unixSeconds) * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function xrpText(drops) {
  const value = Number(drops) / 1_000_000;
  if (!Number.isFinite(value)) return '0';
  return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

/**
 * Post a presale (resale) alert to the Ember group.
 * kind: 'live' | 'milestone' | 'launched' | 'refunded'
 */
export async function postPresaleAlert(presale, kind, extra = {}) {
  const { token: botToken, apiBase, chat } = telegramConfig();
  if (!botToken) {
    console.warn('[presale] TELEGRAM_BOT_TOKEN is not set. The presale alert was skipped.');
    return { ok: false, skipped: true, chat };
  }
  const netLabel = NETWORK_MAP[presale.network]?.label ?? presale.network;
  const ticker = escapeHtml(presale.ticker);
  const goal = BigInt(presale.goalDrops ?? '0');
  const raised = BigInt(presale.raisedDrops ?? '0');
  const percent = goal > 0n ? Number((raised * 100n) / goal) : 0;
  const head =
    kind === 'live'
      ? `🟢 <b>Presale live: $${ticker} — ${escapeHtml(presale.name)}</b>`
      : kind === 'milestone'
        ? `🔥 <b>Presale ${Number(extra.percent ?? percent)}% filled: $${ticker} — ${escapeHtml(presale.name)}</b>`
        : kind === 'launched'
          ? `🚀 <b>Presale launched: $${ticker} — ${escapeHtml(presale.name)} is live</b>`
          : `↩️ <b>Presale failed: $${ticker} — ${escapeHtml(presale.name)}</b>`;

  const lines = [head, '', `Network: <b>${escapeHtml(netLabel)}</b>`];
  if (kind === 'live') lines.push('Status: <b>Live — contributions are open</b>');
  if (kind === 'milestone') lines.push(`Status: <b>${Number(extra.percent ?? percent)}% of the goal raised</b>`);
  if (kind === 'launched') {
    lines.push('Status: <b>Live on the AMM — trading is open</b>');
    lines.push(`Pool liquidity: <b>${xrpText(raised)} XRP</b>`);
  }
  if (kind === 'refunded') {
    lines.push('Status: <b>Soft cap not met — all XRP was sent back to contributors</b>');
  }
  lines.push(
    '',
    `Goal: <b>${xrpText(goal)} XRP</b> · Soft cap: ${xrpText(presale.softCapDrops)} XRP`,
    `Raised: <b>${xrpText(raised)} XRP</b> (${percent}%)`,
    `Supply: ${fmtNumber(presale.supply, 0)} $${ticker}`,
    `Dev: <b>${fmtNumber(presale.devPercent, 2)}%</b> · locked ${Number(presale.devLockDays) === 14 ? '2 weeks' : '1 month'} after launch`,
    `Presale investors: <b>${fmtNumber(presale.investorPercent, 2)}%</b> · AMM pool: <b>${fmtNumber(presale.lpPercent, 2)}%</b>`,
  );
  if (presale.endsAt && kind === 'live') lines.push(`Presale ends: <b>${utcTime(presale.endsAt)}</b>`);
  const goLiveAt =
    presale.launchAt ?? (presale.endsAt ? Number(presale.endsAt) + PRESALE_GO_LIVE_DELAY_SECONDS : null);
  if (goLiveAt && (kind === 'milestone' || kind === 'live')) {
    lines.push(`Token goes live: <b>${utcTime(goLiveAt)}</b> (1 hour after the presale ends)`);
  }
  lines.push(`Issuer: <code>${presale.issuer}</code>`, `Escrow: <code>${presale.escrow}</code>`);
  const links = [];
  if (presale.website) links.push(`<a href="${escapeHtml(presale.website)}">Website</a>`);
  if (presale.twitter) links.push(`<a href="${escapeHtml(presale.twitter)}">X</a>`);
  if (presale.telegram) links.push(`<a href="${escapeHtml(presale.telegram)}">Telegram</a>`);
  if (links.length) lines.push(links.join(' · '));
  if (presale.description) lines.push('', escapeHtml(presale.description));
  const botUsername = getSetting('bot_username');
  if (kind === 'live' || kind === 'milestone') {
    lines.push(
      '',
      botUsername
        ? `Contribute in @${escapeHtml(botUsername)} — send /presales`
        : 'Contribute from the Ember Telegram bot — send /presales',
    );
  } else if (kind === 'launched') {
    lines.push(
      '',
      botUsername
        ? `Trade in @${escapeHtml(botUsername)} — paste the issuer address (CA).`
        : 'Trade from the Ember Telegram bot — paste the issuer address (CA).',
    );
  }
  let text = lines.join('\n');
  if (text.length > 1024) text = `${text.slice(0, 1000).trimEnd()}…`;

  const sendWithRetry = async (method, payload) => {
    const permanent = /chat not found|not enough rights|need administrator rights|CHAT_WRITE_FORBIDDEN|bot was blocked|bot was kicked|unauthorized/i;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await tgCall(botToken, apiBase, method, payload);
      } catch (error) {
        if (/parse|entity/i.test(String(error.description ?? ''))) {
          const key = method === 'sendPhoto' ? 'caption' : 'text';
          const clean = String(payload[key] ?? '').replace(/<[^>]+>/g, '');
          try {
            return await tgCall(botToken, apiBase, method, { ...payload, parse_mode: undefined, [key]: clean });
          } catch (plainError) {
            error = plainError;
          }
        }
        if (attempt >= 3 || permanent.test(String(error.description ?? error.message ?? ''))) {
          console.error(`[presale] ${method} failed after ${attempt} attempt(s):`, error.message);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
  };

  const assetId = presale.logoUrl?.startsWith('/api/assets/') ? presale.logoUrl.slice('/api/assets/'.length) : null;
  const asset = assetId ? getAsset(assetId) : null;
  if (asset?.telegram_file_id) {
    await sendWithRetry('sendPhoto', {
      chat_id: chat,
      photo: asset.telegram_file_id,
      caption: text,
      parse_mode: 'HTML',
    });
  } else {
    await sendWithRetry('sendMessage', {
      chat_id: chat,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  }
  return { ok: true, chat };
}
