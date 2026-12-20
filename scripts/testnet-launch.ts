/**
 * End-to-end Testnet smoke test.
 *
 * 1. Funds a random wallet from the XRPL Testnet faucet.
 * 2. Runs the real launch engine (issuer, supply, AMM pool, blackhole steps).
 * 3. Signs in with the local wallet and registers the launch in the Ember API.
 * 4. Updates the metadata and checks the saved values.
 *
 * Run with the API up:  npm run smoke:testnet
 */
import { Client, Wallet } from 'xrpl';
import { apiGet, apiPost, apiPut, setApiBase } from '../src/lib/api';
import { signInWithWallet } from '../src/lib/auth';
import { executeLaunch } from '../src/lib/launch-engine';
import type { Token } from '../src/lib/types';

const API_BASE = process.env.EMBER_API_URL ?? 'http://127.0.0.1:8787';
setApiBase(API_BASE);

async function main() {
  const health = await apiGet<{ ok: boolean }>('/api/health');
  if (!health.ok) throw new Error('Ember API is not healthy.');

  console.log('Connecting to XRPL Testnet...');
  const client = new Client('wss://s.altnet.rippletest.net:51233');
  await client.connect();

  let wallet: Wallet;
  try {
    console.log('Requesting Testnet XRP from the faucet...');
    const funded = await client.fundWallet();
    wallet = funded.wallet;
    console.log(`Funded wallet ${wallet.address} with ${funded.balance} XRP`);
  } finally {
    await client.disconnect();
  }

  const feeInfo = await apiGet<{ feeAddress: string; percent: number; launchDomain?: string | null }>(
    '/api/fees?network=testnet',
  );
  console.log(`Launch fee: ${feeInfo.percent}% of pool liquidity, paid to ${feeInfo.feeAddress}`);

  const suffix = Date.now().toString(36).toUpperCase().slice(-3);
  const ticker = `SPRK${suffix}`;
  const name = 'Ember Test Spark';
  const description = 'Testnet smoke launch from the Ember launchpad.';

  console.log(`Launching $${ticker} with 10 XRP liquidity and 10% dev claim...`);
  const result = await executeLaunch(
    {
      network: 'testnet',
      owner: { kind: 'local', address: wallet.address, network: 'testnet', wallet },
      ticker,
      supply: '100000000',
      liquidityXrp: '10',
      devPercent: 10,
      feeAddress: feeInfo.feeAddress,
      domain: feeInfo.launchDomain ?? undefined,
    },
    (event) => {
      if (event.status === 'done') console.log(`  done  ${event.id.padEnd(18)} ${event.hash ?? ''}`);
      if (event.status === 'error') console.log(`  ERROR ${event.id.padEnd(18)} ${event.error ?? ''}`);
    },
  );

  if (!result.txs.feePayment) throw new Error('The launch fee payment is missing from the launch result.');
  if (result.feeDrops !== '1000000') throw new Error(`Unexpected fee amount: ${result.feeDrops} drops.`);
  if (feeInfo.launchDomain) {
    if (!result.txs.issuerDomain) throw new Error('The issuer domain transaction is missing from the launch result.');
    const accountInfo = await fetch('https://s.altnet.rippletest.net:51234', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'account_info', params: [{ account: result.issuer, ledger_index: 'validated' }] }),
    }).then((r) => r.json() as Promise<{ result?: { account_data?: { Domain?: string } } }>);
    const expectedDomain = Array.from(new TextEncoder().encode(feeInfo.launchDomain))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
    if (accountInfo.result?.account_data?.Domain?.toUpperCase() !== expectedDomain) {
      throw new Error('The issuer Domain field does not match the launchpad domain.');
    }
    console.log(`  Issuer domain:     ${feeInfo.launchDomain} (on-chain)`);
  }

  console.log(`Issuer: ${result.issuer}`);
  console.log(`LP account: ${result.pool}`);
  console.log(`Pool tokens: ${result.poolTokens}, dev tokens: ${result.devTokens}`);

  const connection = {
    kind: 'local' as const,
    address: wallet.address,
    network: 'testnet' as const,
    wallet,
    source: 'seed',
  };

  console.log('Signing launch registration...');
  const launchSession = await signInWithWallet({
    connection,
    network: 'testnet',
    purpose: 'launch',
    origin: API_BASE,
  });

  console.log('Registering launch (server verifies blackhole and AMM on-chain)...');
  const created = await apiPost<{ token: Token }>(
    '/api/tokens',
    {
      network: 'testnet',
      owner: wallet.address,
      issuer: result.issuer,
      pool: result.pool,
      ticker,
      supply: '100000000',
      liquidityXrp: '10',
      devPercent: 10,
      tradingFee: 300,
      txs: result.txs,
      ammCreateHash: result.ammCreateHash,
      name,
      description,
      logoUrl: null,
      website: 'https://example.com',
      twitter: '@ember_test',
      telegram: '@ember_test',
    },
    launchSession.token,
  );

  console.log(`Registered token id ${created.token.id}`);
  console.log(`  LP token currency: ${created.token.lpTokenCurrency.slice(0, 18)}...`);
  console.log(`  LP token issuer:   ${created.token.lpTokenIssuer}`);
  if (created.token.feeXrp !== '1') throw new Error(`Expected a 1 XRP launch fee, got ${created.token.feeXrp}.`);
  if (created.token.feePercent !== 10) throw new Error('Expected a 10% launch fee.');
  if (created.token.feeTxHash !== result.txs.feePayment) throw new Error('Fee transaction hash was not saved.');
  console.log(`  Launch fee:        ${created.token.feeXrp} XRP (${created.token.feePercent}%)`);

  console.log('Signing edit session...');
  const editSession = await signInWithWallet({
    connection,
    network: 'testnet',
    purpose: 'edit',
    origin: API_BASE,
  });

  console.log('Updating metadata...');
  const updated = await apiPut<{ token: Token }>(
    `/api/tokens/testnet/${result.issuer}`,
    {
      name: `${name} Edited`,
      description: 'Updated description from the Testnet smoke test.',
      logoUrl: null,
      website: 'https://example.org',
      twitter: 'https://x.com/ember_test',
      telegram: '@ember_test_edited',
    },
    editSession.token,
  );

  if (updated.token.name !== `${name} Edited`) throw new Error('Name was not updated.');
  if (updated.token.ticker !== ticker) throw new Error('Ticker changed unexpectedly.');
  if (updated.token.twitter !== 'https://x.com/ember_test') throw new Error('Twitter link was not normalized.');

  const fetched = await apiGet<{ token: Token }>(`/api/tokens/testnet/${result.issuer}`);
  if (fetched.token.description !== updated.token.description) throw new Error('Saved metadata did not persist.');

  console.log('\nPASS: launch, on-chain verification, registry save and metadata edit all succeeded.');
  console.log(`Token page: /token/testnet/${result.issuer}`);
  console.log(`Explorer: https://testnet.xrpl.org/accounts/${result.issuer}`);
}

main().catch((error) => {
  console.error('\nFAIL:', error);
  process.exitCode = 1;
});
