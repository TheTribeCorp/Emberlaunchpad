/**
 * Deploy the Ember Launchpad xrp-ledger.toml Worker to Cloudflare.
 *
 * Needs these environment values:
 *   CLOUDFLARE_API_TOKEN   token with Workers Scripts:Edit and Workers KV Storage:Edit
 *   EMBER_TOML_SYNC_KEY    random secret shared with the bot (min 32 chars)
 * Optional:
 *   CLOUDFLARE_ACCOUNT_ID  account ID (found with the token when empty)
 *   EMBER_TOML_WORKER_NAME Worker script name (default: toml)
 *
 * Run: node scripts/deploy-toml-worker.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';

const TOKEN = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
const SYNC_KEY = (process.env.EMBER_TOML_SYNC_KEY ?? '').trim();
const ACCOUNT_ID = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
const WORKER_NAME = (process.env.EMBER_TOML_WORKER_NAME ?? 'toml').trim();
const KV_TITLE = 'ember-toml';
const SUBDOMAIN_FALLBACK = (process.env.EMBER_WORKERS_SUBDOMAIN ?? 'emberlaunchpad').trim();

if (!TOKEN) throw new Error('CLOUDFLARE_API_TOKEN is not set.');
if (!SYNC_KEY || SYNC_KEY.length < 32) throw new Error('EMBER_TOML_SYNC_KEY is not set. Use 32 or more characters.');

async function cf(pathname, { method = 'GET', json, form } = {}) {
  const headers = { Authorization: `Bearer ${TOKEN}` };
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form) {
    body = form;
  }
  const response = await fetch(`${API}${pathname}`, { method, headers, body });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success) {
    const message = data?.errors?.map((e) => `${e.code}: ${e.message}`).join('; ') || `HTTP ${response.status}`;
    throw new Error(`Cloudflare ${method} ${pathname} failed: ${message}`);
  }
  return data.result;
}

async function main() {
  let accountId = ACCOUNT_ID;
  if (!accountId) {
    const accounts = await cf('/accounts?per_page=50');
    if (!accounts?.length) throw new Error('No Cloudflare account found for this token.');
    accountId = accounts[0].id;
  }

  // workers.dev subdomain (needed for the public Worker URL)
  let subdomain = null;
  try {
    const current = await cf(`/accounts/${accountId}/workers/subdomain`);
    subdomain = current?.subdomain ?? null;
  } catch {
    subdomain = null;
  }
  if (!subdomain) {
    const created = await cf(`/accounts/${accountId}/workers/subdomain`, {
      method: 'PUT',
      json: { subdomain: SUBDOMAIN_FALLBACK },
    });
    subdomain = created?.subdomain ?? SUBDOMAIN_FALLBACK;
  }

  // KV namespace
  const namespaces = await cf(`/accounts/${accountId}/storage/kv/namespaces?per_page=100`);
  let namespace = namespaces.find((n) => n.title === KV_TITLE);
  if (!namespace) {
    namespace = await cf(`/accounts/${accountId}/storage/kv/namespaces`, {
      method: 'POST',
      json: { title: KV_TITLE },
    });
    console.log(`Created KV namespace ${KV_TITLE} (${namespace.id}).`);
  }

  // Worker script
  const workerSource = fs.readFileSync(path.join(ROOT, 'server/cloudflare/toml-worker.mjs'), 'utf8');
  const metadata = {
    main_module: 'toml-worker.mjs',
    compatibility_date: '2026-12-01',
    bindings: [{ type: 'kv_namespace', name: 'TOKENS', namespace_id: namespace.id }],
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append(
    'toml-worker.mjs',
    new Blob([workerSource], { type: 'application/javascript+module' }),
    'toml-worker.mjs',
  );
  await cf(`/accounts/${accountId}/workers/scripts/${WORKER_NAME}`, { method: 'PUT', form });
  console.log(`Deployed Worker "${WORKER_NAME}".`);

  // Make sure the public workers.dev route is on.
  await cf(`/accounts/${accountId}/workers/scripts/${WORKER_NAME}/subdomain`, {
    method: 'POST',
    json: { enabled: true, previews_enabled: false },
  });
  console.log('Enabled workers.dev route.');

  // Shared sync secret (kept out of the script metadata and logs)
  await cf(`/accounts/${accountId}/workers/scripts/${WORKER_NAME}/secrets`, {
    method: 'PUT',
    json: { name: 'SYNC_KEY', text: SYNC_KEY, type: 'secret_text' },
  });
  console.log('Set Worker secret SYNC_KEY.');

  // Ember Launchpad logo for [[ISSUERS]] icon: https://<domain>/brand/ember.png
  const logoPath = path.join(ROOT, 'server/cloudflare/ember-logo.png');
  const logo = fs.readFileSync(logoPath);
  const logoForm = new FormData();
  logoForm.append('metadata', JSON.stringify({ mime: 'image/png' }));
  logoForm.append('value', new Blob([logo], { type: 'image/png' }), 'ember-logo.png');
  await cf(`/accounts/${accountId}/storage/kv/namespaces/${namespace.id}/values/brand:ember`, {
    method: 'PUT',
    form: logoForm,
  });
  console.log(`Uploaded Ember logo (${logo.length} bytes).`);

  const domain = `${WORKER_NAME}.${subdomain}.workers.dev`;
  console.log(`Worker domain: ${domain}`);
  console.log(`TOML URL: https://${domain}/.well-known/xrp-ledger.toml`);

  const tomlResponse = await fetch(`https://${domain}/.well-known/xrp-ledger.toml`, {
    headers: { 'Cache-Control': 'no-cache' },
  });
  console.log(`TOML check: HTTP ${tomlResponse.status} (${(await tomlResponse.text()).length} bytes)`);
  const logoResponse = await fetch(`https://${domain}/brand/ember.png`);
  console.log(`Logo check: HTTP ${logoResponse.status} (${logoResponse.headers.get('content-type') ?? 'no type'})`);
}

main().catch((error) => {
  console.error(error?.message ?? error);
  process.exit(1);
});
