/**
 * Ember Launchpad xrp-ledger.toml Worker.
 *
 * Serves:
 *   GET  https://<domain>/                             -> redirect to the Telegram bot
 *   GET  https://<domain>/.well-known/xrp-ledger.toml  -> TOML for all launched tokens
 *   GET  https://<domain>/brand/ember.png              -> Ember Launchpad logo
 *   GET  https://<domain>/logo/<network>/<issuer>      -> token logo
 *   POST https://<domain>/api/registry/tokens          -> bot sync (Bearer SYNC_KEY)
 *
 * Storage (KV binding TOKENS):
 *   token:<network>:<issuer> = JSON token record
 *   logo:<network>:<issuer>  = image bytes (metadata.mime)
 *   brand:ember              = Ember logo PNG (metadata.mime)
 */

const BRAND_NAME = 'Ember Launchpad';
const BRAND_DESC = 'Tokens launched on Ember Launchpad. Trade in Telegram @Emberlaunchbot.';
const BOT_URL = 'https://t.me/Emberlaunchbot';
const LAUNCHPAD_URL = 'https://t.me/emberlaunchpad';
const NETWORKS = new Set(['mainnet', 'testnet', 'devnet']);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** TOML basic string. JSON string escapes are valid TOML escapes. */
function ts(value) {
  return JSON.stringify(String(value ?? ''));
}

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);
}

function isIssuer(value) {
  return typeof value === 'string' && /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(value);
}

function isCurrency(value) {
  return typeof value === 'string' && /^([A-Za-z0-9?!@#$%^&*(){}[\]|]{3}|[0-9A-Fa-f]{40})$/.test(value);
}

function isHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 500) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function tomlString(value) {
  return JSON.stringify(value);
}

function decodeBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function handleSync(request, env) {
  const header = request.headers.get('authorization') ?? '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!env.SYNC_KEY || !safeEqual(key, env.SYNC_KEY)) {
    return json({ error: 'Unauthorized.' }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }
  const t = body?.token ?? {};
  const network = String(t.network ?? '').toLowerCase();
  const issuer = String(t.issuer ?? '');
  const currency = String(t.currencyCode ?? '');
  if (!NETWORKS.has(network)) return json({ error: 'Unknown network.' }, 400);
  if (!isIssuer(issuer)) return json({ error: 'Invalid issuer address.' }, 400);
  if (!isCurrency(currency)) return json({ error: 'Invalid currency code.' }, 400);
  const name = cleanText(t.name, 60);
  const ticker = cleanText(t.ticker, 40).toUpperCase();
  if (!name || !ticker) return json({ error: 'Token name and ticker are required.' }, 400);

  const record = {
    network,
    issuer,
    currency,
    name,
    ticker,
    description: cleanText(t.description, 400),
    website: isHttpsUrl(t.website) ? t.website : null,
    twitter: isHttpsUrl(t.twitter) ? t.twitter : null,
    telegram: isHttpsUrl(t.telegram) ? t.telegram : null,
    logoExternal: null,
    hasLogo: false,
    createdAt: typeof t.createdAt === 'string' ? t.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // Replace or remove the stored token logo.
  if (body?.logo && typeof body.logo.base64 === 'string') {
    const mime = String(body.logo.mime ?? '');
    if (!IMAGE_TYPES.has(mime)) return json({ error: 'Unsupported logo type.' }, 400);
    let bytes;
    try {
      bytes = decodeBase64(body.logo.base64);
    } catch {
      return json({ error: 'Invalid logo data.' }, 400);
    }
    if (bytes.length < 32 || bytes.length > MAX_LOGO_BYTES) {
      return json({ error: 'Logo size is not allowed.' }, 400);
    }
    await env.TOKENS.put(`logo:${network}:${issuer}`, bytes, { metadata: { mime } });
    record.hasLogo = true;
  } else {
    await env.TOKENS.delete(`logo:${network}:${issuer}`);
    if (isHttpsUrl(body?.logoExternal)) record.logoExternal = body.logoExternal;
  }

  await env.TOKENS.put(`token:${network}:${issuer}`, JSON.stringify(record));
  return json({ ok: true, network, issuer });
}

async function listTokens(env) {
  const tokens = [];
  let cursor;
  do {
    const page = await env.TOKENS.list({ prefix: 'token:', cursor });
    const values = await Promise.all(page.keys.map((key) => env.TOKENS.get(key.name)));
    for (const value of values) {
      if (!value) continue;
      try {
        tokens.push(JSON.parse(value));
      } catch {
        /* skip a malformed record */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  tokens.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return tokens;
}

function tokenIcon(origin, token) {
  if (token.hasLogo) return `${origin}/logo/${token.network}/${token.issuer}`;
  if (token.logoExternal) return token.logoExternal;
  return null;
}

async function buildToml(request, env) {
  const origin = new URL(request.url).origin;
  const tokens = await listTokens(env);
  const lines = [
    '# Ember Launchpad',
    '# Tokens launched on Ember Launchpad.',
    `# Trade in Telegram: ${BOT_URL}`,
    `# Launchpad channel: ${LAUNCHPAD_URL}`,
    '',
    '[[PRINCIPALS]]',
    'name = "Ember Launchpad"',
    'x = "@Emberlaunchbot"',
    'telegram = "@emberlaunchpad"',
    '',
  ];
  const seenAccounts = new Set();
  for (const token of tokens) {
    const networkLine = token.network === 'mainnet' ? '' : `network = ${ts(token.network)}`;

    lines.push('[[ISSUERS]]');
    lines.push(`address = ${ts(token.issuer)}`);
    lines.push(`name = ${ts(BRAND_NAME)}`);
    lines.push(`desc = ${ts(BRAND_DESC)}`);
    lines.push(`icon = ${ts(`${origin}/brand/ember.png`)}`);
    if (networkLine) lines.push(networkLine);
    lines.push('');

    const accountKey = `${token.network}:${token.issuer}`;
    if (!seenAccounts.has(accountKey)) {
      seenAccounts.add(accountKey);
      lines.push('[[ACCOUNTS]]');
      lines.push(`address = ${ts(token.issuer)}`);
      lines.push(`network = ${ts(token.network === 'mainnet' ? 'main' : token.network)}`);
      lines.push(`desc = ${ts('Ember Launchpad token issuer')}`);
      lines.push('');
    }

    lines.push('[[TOKENS]]');
    lines.push(`issuer = ${ts(token.issuer)}`);
    lines.push(`currency = ${ts(token.currency)}`);
    lines.push(`name = ${ts(token.name)}`);
    if (token.description) lines.push(`desc = ${ts(token.description)}`);
    const icon = tokenIcon(origin, token);
    if (icon) lines.push(`icon = ${ts(icon)}`);
    if (networkLine) lines.push(networkLine);
    lines.push('');
    lines.push('[[TOKENS.URLS]]');
    lines.push(`url = ${ts(BOT_URL)}`);
    lines.push('type = "social"');
    lines.push(`title = ${ts('Trade on Ember Launchpad')}`);
    lines.push('');
    lines.push('[[TOKENS.URLS]]');
    lines.push(`url = ${ts(LAUNCHPAD_URL)}`);
    lines.push('type = "social"');
    lines.push(`title = ${ts('Launched on Ember Launchpad')}`);
    lines.push('');
    const extraLinks = [
      ['website', 'Website', token.website],
      ['social', 'X / Twitter', token.twitter],
      ['social', 'Telegram', token.telegram],
    ];
    for (const [type, title, url] of extraLinks) {
      if (!isHttpsUrl(url)) continue;
      lines.push('[[TOKENS.URLS]]');
      lines.push(`url = ${ts(url)}`);
      lines.push(`type = ${ts(type)}`);
      lines.push(`title = ${ts(title)}`);
      lines.push('');
    }
  }
  return `${lines.join('\n')}\n`;
}

async function serveImage(env, key, fallbackType = 'application/octet-stream') {
  const { value, metadata } = await env.TOKENS.getWithMetadata(key, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404, headers: CORS });
  return new Response(value, {
    headers: {
      ...CORS,
      'Content-Type': metadata?.mime || fallbackType,
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/.well-known/xrp-ledger.toml' && (request.method === 'GET' || request.method === 'HEAD')) {
      const body = await buildToml(request, env);
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: {
          ...CORS,
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
        },
      });
    }

    if (url.pathname === '/brand/ember.png' && request.method === 'GET') {
      return serveImage(env, 'brand:ember', 'image/png');
    }

    const logoMatch = /^\/logo\/([a-z]+)\/(r[1-9A-HJ-NP-Za-km-z]{24,34})$/.exec(url.pathname);
    if (logoMatch && request.method === 'GET') {
      return serveImage(env, `logo:${logoMatch[1]}:${logoMatch[2]}`);
    }

    if (url.pathname === '/api/registry/tokens' && request.method === 'POST') {
      return handleSync(request, env);
    }

    if (url.pathname === '/api/registry/tokens' && request.method === 'GET') {
      const tokens = await listTokens(env);
      return json({ tokens: tokens.map((t) => ({ network: t.network, issuer: t.issuer, currency: t.currency, name: t.name, ticker: t.ticker })) });
    }

    if ((url.pathname === '/' || url.pathname === '/index.html') && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(null, {
        status: 302,
        headers: {
          ...CORS,
          Location: BOT_URL,
          'Cache-Control': 'no-store',
        },
      });
    }

    return new Response('Not found', { status: 404, headers: CORS });
  },
};
