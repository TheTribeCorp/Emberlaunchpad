/**
 * End-to-end Telegram bot smoke test on XRPL Testnet.
 *
 * Starts a local mock of the Telegram Bot API, runs server/bot.mjs against it
 * with a separate test database, then acts as a Telegram user:
 *   /start -> create wallet -> /fund -> external wallet sends XRP ->
 *   /launch (all steps + logo) -> confirm -> on-chain launch -> edit name ->
 *   /fees and /mytokens. Then two more launches: dev tokens claimed at launch,
 *   and dev tokens held with Claim later until claimed in My tokens.
 *
 * Run: npm run smoke:bot
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Client, Wallet } from 'xrpl';

const ROOT = process.cwd();
const DB_PATH = path.join(ROOT, 'server', 'data', 'bot-test.sqlite');
const USER_ID = 99001122;
const TRADER_ID = 99001133;
const TRADER2_ID = 99001144;
const TESTNET_RPC = 'https://s.altnet.rippletest.net:51234';
const TESTNET_WSS = 'wss://s.altnet.rippletest.net:51233';
const BLACKHOLE = 'rrrrrrrrrrrrrrrrrrrrBZbvji';
const BOT_TOKEN = '123456:TEST_TOKEN';
const LAUNCH_DOMAIN = (process.env.SMOKE_LAUNCH_DOMAIN ?? '').trim() || 'emberlaunchpad.test';
const TOML_SYNC_KEY = (process.env.SMOKE_TOML_SYNC_KEY ?? '').trim();
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3ZUwAAAABJRU5ErkJggg==',
  'base64',
);

interface MockMessage {
  message_id: number;
  chat_id: number | string;
  text: string;
  keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
  edited: boolean;
  photo?: string;
  /** Bumped on each send and edit, so waits see menu edits too. */
  seq: number;
}

interface MockUpdate {
  update_id: number;
  message?: Record<string, unknown>;
  callback_query?: Record<string, unknown>;
}

const messages: MockMessage[] = [];
const queuedUpdates: MockUpdate[] = [];
const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
let nextUpdateId = 1;
let nextMessageId = 1;
let nextSeq = 0;
let mockPort = 0;
let botLog = '';

function flattenKeyboard(replyMarkup: unknown): MockMessage['keyboard'] {
  const rows = (replyMarkup as { inline_keyboard?: Array<Array<Record<string, string>>> } | undefined)?.inline_keyboard ?? [];
  return rows;
}

const telegramServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname.startsWith(`/file/bot${BOT_TOKEN}/`)) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG_1X1.length });
    res.end(PNG_1X1);
    return;
  }
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404).end('not found');
      return;
    }
    const method = match[1];
    let payload: Record<string, unknown> = {};
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    calls.push({ method, payload });
    const send = (result: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    };
    const chatId = typeof payload.chat_id === 'string' ? payload.chat_id : Number(payload.chat_id ?? USER_ID);

    if (method === 'getMe') {
      send({ id: 123456, is_bot: true, first_name: 'Ember Test', username: 'ember_test_bot' });
    } else if (method === 'getUpdates') {
      const offset = Number(payload.offset ?? 0);
      const out = queuedUpdates.filter((u) => u.update_id >= offset);
      queuedUpdates.length = 0;
      send(out);
    } else if (method === 'sendMessage') {
      const message_id = nextMessageId++;
      const text = String(payload.text ?? '');
      messages.push({
        message_id,
        chat_id: chatId,
        text,
        keyboard: flattenKeyboard(payload.reply_markup),
        edited: false,
        seq: ++nextSeq,
      });
      send({ message_id, chat: { id: chatId, type: 'private' }, text });
    } else if (method === 'sendPhoto') {
      const message_id = nextMessageId++;
      const text = String(payload.caption ?? '');
      messages.push({
        message_id,
        chat_id: chatId,
        text,
        keyboard: [],
        edited: false,
        photo: String(payload.photo ?? ''),
        seq: ++nextSeq,
      });
      send({ message_id, chat: { id: chatId, type: 'supergroup' }, caption: text });
    } else if (method === 'editMessageText') {
      const message_id = Number(payload.message_id);
      const existing = messages.find((m) => m.message_id === message_id);
      const text = String(payload.text ?? '');
      if (existing) {
        existing.text = text;
        existing.keyboard = flattenKeyboard(payload.reply_markup);
        existing.edited = true;
        existing.seq = ++nextSeq;
      }
      send({ message_id, chat: { id: chatId, type: 'private' }, text });
    } else if (method === 'getFile') {
      send({ file_id: String(payload.file_id ?? 'logo'), file_path: 'photos/logo.png', file_size: PNG_1X1.length });
    } else if (method === 'answerCallbackQuery' || method === 'setMyCommands' || method === 'deleteWebhook') {
      send(true);
    } else {
      send(true);
    }
  });
});

function mark(): number {
  return nextSeq;
}

function findButton(message: MockMessage, textOrData: string): { text: string; callback_data?: string; url?: string } | null {
  for (const row of message.keyboard) {
    for (const button of row) {
      if (button.callback_data === textOrData || button.text.includes(textOrData) || button.url === textOrData) return button;
    }
  }
  return null;
}

async function waitForMessage(
  label: string,
  predicate: (message: MockMessage) => boolean,
  fromIndex: number,
  timeoutMs = 20_000,
): Promise<MockMessage> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = messages
      .filter((m) => m.seq > fromIndex && predicate(m))
      .sort((a, b) => a.seq - b.seq)[0];
    if (found) return found;
    if (botExited) throw new Error(`Bot exited before: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const recent = messages
    .slice(Math.max(0, fromIndex - 2))
    .slice(-6)
    .map((m) => `  [${m.message_id}] ${m.text.replace(/\n+/g, ' | ').slice(0, 220)}`)
    .join('\n');
  throw new Error(`Timed out waiting for: ${label}\nRecent messages:\n${recent}\nBot log:\n${botLog.slice(-1500)}`);
}

function pushMessage(message: Record<string, unknown>, userId: number = USER_ID) {
  queuedUpdates.push({
    update_id: nextUpdateId++,
    message: {
      message_id: nextMessageId++,
      from: { id: userId, is_bot: false, first_name: userId === USER_ID ? 'Tester' : 'Trader' },
      chat: { id: userId, type: 'private' },
      date: Math.floor(Date.now() / 1000),
      ...message,
    },
  });
}

async function userText(text: string) {
  pushMessage({ text });
}

async function userTextAs(userId: number, text: string) {
  pushMessage({ text }, userId);
}

async function userPhoto() {
  pushMessage({ photo: [{ file_id: 'test-logo', file_unique_id: 'u1', width: 1, height: 1, file_size: PNG_1X1.length }] });
}

async function click(data: string, messageId?: number, buttonText?: string) {
  await clickAs(USER_ID, data, messageId, buttonText);
}

async function clickAs(userId: number, data: string, messageId?: number, buttonText?: string) {
  const message = messageId
    ? messages.find((m) => m.message_id === messageId && m.chat_id === userId)
    : [...messages].reverse().find((m) => m.chat_id === userId && findButton(m, data));
  if (!message) throw new Error(`No message with button ${data}`);
  queuedUpdates.push({
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb-${nextUpdateId}`,
      from: { id: userId, is_bot: false, first_name: userId === USER_ID ? 'Tester' : 'Trader' },
      message: {
        message_id: message.message_id,
        chat: { id: userId, type: 'private' },
      },
      chat_instance: 'test',
      data,
    },
  });
  if (buttonText) {
    const button = findButton(message, data);
    if (!button || !button.text.includes(buttonText)) {
      throw new Error(`Button ${data} has text "${button?.text}", expected to include "${buttonText}"`);
    }
  }
}

let bot: ChildProcess | null = null;
let botExited = false;

function cleanupFiles() {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(`${DB_PATH}${suffix}`, { force: true });
    } catch {
      /* ignore */
    }
  }
}

async function rpcTx(hash: string): Promise<Record<string, unknown>> {
  const response = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'tx', params: [{ transaction: hash }] }),
  });
  const json = (await response.json()) as { result?: Record<string, unknown> };
  if (!json.result) throw new Error('Could not read the fee transaction.');
  return json.result;
}

async function rpcRequest(method: string, params: unknown[]): Promise<Record<string, unknown>> {
  const response = await fetch(TESTNET_RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }),
  });
  const json = (await response.json()) as { result?: Record<string, unknown> };
  if (!json.result) throw new Error(`RPC ${method} failed.`);
  return json.result;
}

async function sendFromFaucet(destination: string, drops: bigint) {
  const client = new Client(TESTNET_WSS);
  await client.connect();
  try {
    const faucet = await client.fundWallet();
    const prepared = await client.autofill({
      TransactionType: 'Payment',
      Account: faucet.wallet.address,
      Destination: destination,
      Amount: drops.toString(),
    });
    const signed = faucet.wallet.sign(prepared);
    const result = await client.submitAndWait(signed.tx_blob);
    const code = (result.result as { meta?: { TransactionResult?: string } }).meta?.TransactionResult;
    if (code !== 'tesSUCCESS') throw new Error(`Faucet payment failed: ${code}`);
  } finally {
    await client.disconnect();
  }
}

async function accountDrops(address: string): Promise<{ balance: bigint; ownerCount: bigint }> {
  const result = await rpcRequest('account_info', [{ account: address, ledger_index: 'validated' }]);
  const data = result.account_data as { Balance?: string; OwnerCount?: number } | undefined;
  return { balance: BigInt(data?.Balance ?? '0'), ownerCount: BigInt(data?.OwnerCount ?? 0) };
}

async function main() {
  cleanupFiles();
  await new Promise<void>((resolve) => telegramServer.listen(0, '127.0.0.1', resolve));
  const address = telegramServer.address();
  mockPort = typeof address === 'object' && address ? address.port : 0;
  const apiBase = `http://127.0.0.1:${mockPort}`;

  bot = spawn(process.execPath, ['server/bot.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_API_BASE: apiBase,
      EMBER_BOT_NETWORK: 'testnet',
      EMBER_DB_PATH: DB_PATH,
      EMBER_SECRET_KEY: '11'.repeat(32),
      EMBER_LAUNCH_DOMAIN: LAUNCH_DOMAIN,
      EMBER_TOML_SYNC: TOML_SYNC_KEY ? 'on' : 'off',
      EMBER_TOML_SYNC_KEY: TOML_SYNC_KEY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bot.stdout?.on('data', (chunk) => {
    botLog += String(chunk);
  });
  bot.stderr?.on('data', (chunk) => {
    botLog += String(chunk);
  });
  bot.on('exit', () => {
    botExited = true;
  });

  const bootStarted = Date.now();
  while (!calls.some((c) => c.method === 'setMyCommands') && !botExited && Date.now() - bootStarted < 15_000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (botExited) throw new Error(`Bot failed to start.\n${botLog}`);
  console.log('Bot started against the mock Telegram API.');

  /* 1. /start -> create wallet */
  let from = mark();
  await userText('/start');
  const startMessage = await waitForMessage('start menu', (m) => m.text.includes('Ember on XRPL'), from);
  if (!startMessage.text.includes('not created yet')) throw new Error('New user should not have a wallet yet.');
  console.log('PASS /start shows the main menu with no wallet.');

  from = mark();
  await click('menu:wallet');
  const walletMessage = await waitForMessage('wallet created', (m) => m.text.includes('Wallet created'), from);
  const addressMatch = /<code>(r[1-9A-HJ-NP-Za-km-z]{24,34})<\/code>/.exec(walletMessage.text);
  if (!addressMatch) throw new Error('Wallet message has no XRPL address.');
  const botAddress = addressMatch[1];
  const phraseMatch = /12-word phrase:\s*<code>([a-z ]+)<\/code>/i.exec(walletMessage.text);
  if (!phraseMatch || phraseMatch[1].trim().split(/\s+/).length !== 12) {
    throw new Error('Wallet creation message does not show a 12-word phrase.');
  }
  const privateMatch = /Private key:\s*<code>([0-9A-Fa-f]+)<\/code>/.exec(walletMessage.text);
  if (!privateMatch || privateMatch[1].length < 64) {
    throw new Error('Wallet creation message does not show a private key.');
  }

  const botPhrase = phraseMatch[1].trim();
  const botPrivateKey = privateMatch[1];
  let db = new DatabaseSync(DB_PATH);
  const walletRow = db.prepare('SELECT * FROM bot_wallets WHERE telegram_user_id = ?').get(String(USER_ID)) as
    | Record<string, string>
    | undefined;
  if (!walletRow) throw new Error('Bot wallet was not saved.');
  if (walletRow.address !== botAddress || walletRow.network !== 'testnet') throw new Error('Saved wallet does not match.');
  if (String(walletRow.encrypted_seed ?? '') !== '') {
    throw new Error('Wallet key must not be stored on the server.');
  }
  const rawDb = fs.readFileSync(DB_PATH);
  if (rawDb.includes(Buffer.from(botPhrase)) || rawDb.includes(Buffer.from(botPrivateKey))) {
    throw new Error('Wallet key appears in the database file.');
  }
  console.log(`PASS wallet created; keys shown once and not stored on the server: ${botAddress}`);

  /* 1b. Main wallet keys, /lock and unlock */
  from = mark();
  await click('wallet:keys');
  const shownKeys = await waitForMessage('main wallet keys', (m) => m.text.includes('Main wallet keys'), from);
  if (!shownKeys.text.includes(botPhrase) || !shownKeys.text.includes(botPrivateKey)) {
    throw new Error('Show keys message does not contain the wallet phrase and private key.');
  }
  from = mark();
  await userText('/lock');
  await waitForMessage('keys locked', (m) => m.text.includes('Keys locked'), from);
  from = mark();
  await userText('/wallet');
  const walletAgain = await waitForMessage(
    'wallet screen after lock',
    (m) => m.text.includes('Your wallet') && m.text.includes(botAddress),
    from,
  );
  from = mark();
  await click('wallet:keys', walletAgain.message_id);
  await waitForMessage('unlock prompt', (m) => m.text.includes('Unlock your wallet'), from);
  from = mark();
  await userText(botPhrase);
  const unlockedKeys = await waitForMessage('keys after unlock', (m) => m.text.includes('Main wallet keys'), from);
  if (!unlockedKeys.text.includes(botPrivateKey)) {
    throw new Error('Unlock with the phrase did not show the private key.');
  }
  console.log('PASS main wallet shows the 12-word phrase and private key, /lock removes the key from memory, and the key unlocks it again.');

  /* 2. /fund -> bot shows address -> external wallet sends XRP */
  from = mark();
  await userText('/fund');
  const fundMessage = await waitForMessage('funding prompt', (m) => m.text.includes('Fund your wallet'), from);
  if (!fundMessage.text.includes(botAddress)) throw new Error('Funding prompt does not show the bot wallet address.');
  const fundButton = fundMessage.keyboard.flat().find((b) => b.callback_data?.startsWith('fund:check:'));
  if (!fundButton?.callback_data) throw new Error('Funding prompt has no check button.');
  console.log('PASS funding prompt shows the wallet address and check button.');

  const fundId = fundButton.callback_data.slice('fund:check:'.length);
  const fundRow = db.prepare('SELECT * FROM fund_requests WHERE id = ?').get(fundId) as Record<string, string> | undefined;
  if (!fundRow || fundRow.address !== botAddress || fundRow.status !== 'pending') {
    throw new Error('Funding request was not saved correctly.');
  }

  from = mark();
  const client = new Client('wss://s.altnet.rippletest.net:51233');
  await client.connect();
  let externalAddress = '';
  let faucetWallet: Wallet | null = null;
  try {
    const funded = await client.fundWallet();
    externalAddress = funded.wallet.address;
    faucetWallet = funded.wallet;
    console.log(`External wallet ${externalAddress} funded with ${funded.balance} XRP from the faucet.`);
    const prepared = await client.autofill({
      TransactionType: 'Payment',
      Account: funded.wallet.address,
      Destination: botAddress,
      Amount: '25000000', // 25 XRP
    });
    const signed = funded.wallet.sign(prepared);
    const result = await client.submitAndWait(signed.tx_blob);
    const code = (result.result as { meta?: { TransactionResult?: string } }).meta?.TransactionResult;
    if (code !== 'tesSUCCESS') throw new Error(`External funding payment failed: ${code}`);
    console.log(`PASS external wallet sent 25 XRP to the bot wallet (${signed.hash.slice(0, 12)}…).`);
  } finally {
    await client.disconnect();
  }

  const paymentMessage = await waitForMessage('payment received', (m) => m.text.includes('Payment received'), from, 25_000);
  if (!paymentMessage.text.includes('25 XRP')) throw new Error('Payment notification does not show 25 XRP.');
  db = new DatabaseSync(DB_PATH);
  const fundedRow = db.prepare('SELECT * FROM fund_requests WHERE id = ?').get(fundId) as Record<string, string> | undefined;
  if (fundedRow?.status !== 'funded') throw new Error('Bot did not mark the funding request as funded.');
  console.log('PASS bot detected the external payment and marked the request funded.');

  /* 3. Launch flow */
  from = mark();
  await userText('/launch');
  const modePrompt = await waitForMessage('launch mode', (m) => m.text.includes('Choose how you want to launch'), from);
  await click('launch:mode:instant', modePrompt.message_id);
  await waitForMessage('launch step 1', (m) => m.text.includes('Step 1 of 12'), from);
  await userText('Ember Bot Spark');
  await waitForMessage('launch step 2', (m) => m.text.includes('Step 2 of 12'), from);
  await userText('BOTSPK');
  await waitForMessage('launch step 3', (m) => m.text.includes('Step 3 of 12'), from);
  await userText('Token launched from Telegram on Testnet.');
  const supplyPrompt = await waitForMessage('launch step 4', (m) => m.text.includes('Step 4 of 12'), from);
  await click('flow:supply:100000000', supplyPrompt.message_id);
  const liquidityPrompt = await waitForMessage('launch step 5', (m) => m.text.includes('Step 5 of 12'), from);
  if (!liquidityPrompt.text.includes('10%')) throw new Error('Liquidity step does not explain the 10% fee.');
  await click('flow:liq:10', liquidityPrompt.message_id);
  await waitForMessage('launch trading fee step', (m) => m.text.includes('Step 6 of 12'), from);
  from = mark();
  await userText('1.5');
  await waitForMessage('trading fee too high', (m) => m.text.includes('Send a trading fee from 0% to 1%'), from);
  from = mark();
  await userText('0.3');
  const devPrompt = await waitForMessage('launch step 7', (m) => m.text.includes('Step 7 of 12'), from);
  if (!devPrompt.text.includes('AMM trading fee: <b>0.3%</b>')) {
    throw new Error('Dev step does not show the chosen AMM trading fee.');
  }
  if (!devPrompt.text.includes('Launch fee (10% of LP): <b>1 XRP</b>')) {
    throw new Error('Dev step does not show the 1 XRP fee for a 10 XRP pool.');
  }
  await click('flow:dev:5', devPrompt.message_id);
  const escrowPrompt = await waitForMessage('launch escrow step', (m) => m.text.includes('Step 8 of 12'), from);
  if (!findButton(escrowPrompt, 'flow:escrow:claim') || !findButton(escrowPrompt, 'flow:escrow:escrow')) {
    throw new Error('Dev tokens step has no Claim or Escrow button.');
  }
  from = mark();
  await click('flow:escrow:escrow', escrowPrompt.message_id);
  const escrowTimePrompt = await waitForMessage(
    'escrow time buttons',
    (m) => m.text.includes('Choose the escrow <b>release time</b>'),
    from,
  );
  if (!findButton(escrowTimePrompt, 'flow:escrow:custom')) throw new Error('Escrow time step has no Custom time button.');
  const pad = (n: number) => String(n).padStart(2, '0');
  const releaseDate = new Date(Date.now() + 7000);
  const releaseText =
    `${releaseDate.getUTCFullYear()}-${pad(releaseDate.getUTCMonth() + 1)}-${pad(releaseDate.getUTCDate())} ` +
    `${pad(releaseDate.getUTCHours())}:${pad(releaseDate.getUTCMinutes())}:${pad(releaseDate.getUTCSeconds())}`;
  from = mark();
  await click('flow:escrow:custom', escrowTimePrompt.message_id);
  await waitForMessage('escrow time prompt', (m) => m.text.includes('escrow <b>release time</b>'), from);
  await userText(releaseText);
  await waitForMessage('launch logo step', (m) => m.text.includes('Step 9 of 12'), from);
  from = messages.length;
  await userPhoto();
  const websitePrompt = await waitForMessage('launch website step', (m) => m.text.includes('Step 10 of 12'), from);
  await userText('https://example.com/bot');
  const twitterPrompt = await waitForMessage('launch twitter step', (m) => m.text.includes('Step 11 of 12'), from);
  await click('flow:skip:twitter', twitterPrompt.message_id);
  const telegramPrompt = await waitForMessage('launch telegram step', (m) => m.text.includes('Step 12 of 12'), from);
  await userText('@ember_bot_test');
  const confirmStart = mark();
  const confirmMessage = await waitForMessage('confirm summary', (m) => m.text.includes('Final check: launch $BOTSPK?'), confirmStart);
  const confirmText = confirmMessage.text;
  for (const expected of [
    'Pool liquidity: <b>10 XRP</b>',
    'AMM trading fee: <b>0.3%</b>',
    'Dev claim: <b>5%</b>',
    'Dev tokens: escrow until',
    'Launch fee (10% of LP): <b>1 XRP</b>',
    'XRP needed for launch: <b>13.925 XRP</b>',
    'Wallet balance: 25 XRP',
  ]) {
    if (!confirmText.includes(expected)) throw new Error(`Confirm summary is missing "${expected}".\n${confirmText}`);
  }
  const launchButton = findButton(confirmMessage, 'flow:confirm');
  if (!launchButton) throw new Error('Confirm message has no launch button.');
  console.log('PASS launch steps collected with dev escrow, logo uploaded, and summary shows the 10% fee.');

  /* 4. Launch on-chain. /lock first, so the launch asks for the wallet key. */
  from = mark();
  await userText('/lock');
  await waitForMessage('keys locked before launch', (m) => m.text.includes('Keys locked'), from);
  const confirmMark = mark();
  await click('flow:confirm', confirmMessage.message_id);
  await waitForMessage('launch unlock prompt', (m) => m.text.includes('Unlock your wallet'), confirmMark);
  await userText(botPhrase);
  const confirmAgain = await waitForMessage(
    'confirm screen after unlock',
    (m) => m.text.includes('Final check: launch $BOTSPK?') && m.text.includes('You have enough XRP'),
    confirmMark,
  );
  await click('flow:confirm', confirmAgain.message_id);
  const success = await waitForMessage(
    'launch success',
    (m) => m.text.includes('is live on Testnet'),
    confirmMark,
    140_000,
  );
  if (success.edited && botExited) throw new Error('Bot exited during launch.');
  const tokenId = (() => {
    const buttons = success.keyboard.flat();
    const editButton = buttons.find((b) => b.callback_data?.startsWith('edit:menu:'));
    if (!editButton?.callback_data) throw new Error('Success message has no Edit metadata button.');
    return editButton.callback_data.slice('edit:menu:'.length);
  })();
  if (success.keyboard.flat().some((b) => b.url?.includes('/token/'))) {
    throw new Error('Success message should not include a web token page link.');
  }
  if (!success.text.includes('Dev escrow:')) throw new Error('Success message does not mention the dev escrow.');
  if (!success.text.includes('AMM trading fee: <b>0.3%</b>')) {
    throw new Error('Success message does not show the AMM trading fee.');
  }
  console.log('PASS token launched from Telegram.');

  db = new DatabaseSync(DB_PATH);
  const token = db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId) as Record<string, string> | undefined;
  if (!token) throw new Error('Launched token was not saved in the registry.');
  const txs = JSON.parse(token.txs_json) as Record<string, string>;
  const checks: Array<[string, boolean]> = [
    ['ticker', token.ticker === 'BOTSPK'],
    ['owner is bot wallet', token.owner === botAddress],
    ['network', token.network === 'testnet'],
    ['supply', token.supply === '100000000'],
    ['liquidity', token.liquidity_xrp === '10'],
    ['dev percent', Number(token.dev_percent) === 5],
    ['fee percent', Number(token.fee_percent) === 10],
    ['fee xrp', token.fee_xrp === '1'],
    ['fee drops', token.fee_drops === '1000000'],
    ['fee tx saved', Boolean(token.fee_tx_hash) && token.fee_tx_hash === txs.feePayment],
    ['source', token.source === 'telegram'],
    ['telegram user', token.telegram_user_id === String(USER_ID)],
    ['logo', Boolean(token.logo_url?.startsWith('/api/assets/'))],
    ['website', token.website === 'https://example.com/bot'],
    ['telegram link', token.telegram === 'https://t.me/ember_bot_test'],
    ['16 transactions', Object.keys(txs).length === 16],
    ['issuer domain tx', Boolean(txs.issuerDomain)],
    ['issuer lock tx', Boolean(txs.issuerLock)],
    ['dev escrow tx', Boolean(txs.devEscrow)],
    ['buy slippage auto', Number(token.buy_slippage) === 10],
    ['sell slippage auto', Number(token.sell_slippage) === 10],
    ['trading fee 0.3%', Number(token.trading_fee) === 300],
    ['fee wallet', Boolean(token.fee_address)],
  ];
  for (const [label, ok] of checks) {
    if (!ok) throw new Error(`Token check failed: ${label}`);
  }
  const logoAsset = db
    .prepare('SELECT id, mime, telegram_file_id FROM assets WHERE id = ?')
    .get(token.logo_url.slice('/api/assets/'.length)) as Record<string, string> | undefined;
  if (!logoAsset) throw new Error('Uploaded logo asset is missing.');
  if (logoAsset.telegram_file_id !== 'test-logo') throw new Error('Logo asset did not save the Telegram file id.');

  const feeTx = await rpcTx(token.fee_tx_hash);
  if (feeTx.Destination !== token.fee_address || String(feeTx.Amount) !== '1000000' || feeTx.Account !== botAddress) {
    throw new Error('On-chain fee payment does not match the saved fee data.');
  }
  const feeMeta = feeTx.meta as { TransactionResult?: string } | undefined;
  if (feeMeta?.TransactionResult !== 'tesSUCCESS' || feeTx.validated !== true) {
    throw new Error('Fee payment is not validated on-chain.');
  }
  console.log('PASS registry row, logo, 16 transactions, slippage and the on-chain 10% fee payment all match.');

  /* 3b. Issuer Domain field is set on-chain before the master key is disabled */
  const issuerAccount = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'account_info', params: [{ account: token.issuer, ledger_index: 'validated' }] }),
  }).then((r) => r.json() as Promise<{ result?: { account_data?: { Domain?: string; Flags?: number } } }>);
  if ((Number(issuerAccount.result?.account_data?.Flags ?? 0) & 0x40000000) === 0) {
    throw new Error('Issuer does not allow trust line locking (asfAllowTrustLineLocking).');
  }
  console.log('PASS issuer allows trust line locking on-chain.');
  const expectedDomainHex = Buffer.from(LAUNCH_DOMAIN, 'utf8').toString('hex').toUpperCase();
  if (issuerAccount.result?.account_data?.Domain?.toUpperCase() !== expectedDomainHex) {
    throw new Error(
      `Issuer Domain field is wrong: ${JSON.stringify(issuerAccount.result?.account_data?.Domain ?? null)}`,
    );
  }
  const domainTx = await rpcTx(txs.issuerDomain);
  const lockMasterTx = await rpcTx(txs.lockIssuerMaster);
  if (Number(domainTx.ledger_index) >= Number(lockMasterTx.ledger_index)) {
    throw new Error('Issuer domain was not set before the issuer master key was disabled.');
  }
  console.log(`PASS issuer Domain field is ${LAUNCH_DOMAIN} on-chain, set before the master key was disabled.`);

  /* 4a. Listing post in @emberlaunchpad */
  const listingMessage = await waitForMessage(
    'channel listing',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('$BOTSPK'),
    confirmMark,
    30_000,
  );
  for (const expected of [
    'Total supply: <b>100,000,000</b>',
    'FDV:',
    'Market cap:',
    `Issuer: <code>${token.issuer}</code>`,
    `Dev wallet: <code>${botAddress}</code>`,
    'Trading fee: 0.3%',
  ]) {
    if (!listingMessage.text.includes(expected)) {
      throw new Error(`Channel listing is missing "${expected}".\n${listingMessage.text}`);
    }
  }
  if (listingMessage.photo !== 'test-logo') {
    throw new Error('Channel listing did not include the token logo.');
  }
  console.log('PASS token listed in @emberlaunchpad with logo, total supply, FDV, issuer, dev wallet and market cap.');

  const escrowRow = db
    .prepare('SELECT * FROM dev_escrows WHERE token_id = ?')
    .get(tokenId) as Record<string, string | number> | undefined;
  if (!escrowRow) throw new Error('Dev escrow row was not saved.');
  if (escrowRow.status !== 'pending' || escrowRow.create_tx_hash !== txs.devEscrow) {
    throw new Error('Dev escrow row does not match the launch transaction.');
  }
  if (String(escrowRow.amount) !== '5000000') throw new Error('Dev escrow amount is not the 5% dev claim.');
  if (Number(escrowRow.cancel_after) <= Number(escrowRow.finish_after)) {
    throw new Error('Dev escrow cancel time must be after the release time.');
  }
  const pendingLineCheck = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'account_lines',
      params: [{ account: botAddress, peer: token.issuer, ledger_index: 'validated' }],
    }),
  }).then((r) => r.json() as Promise<{ result?: { lines?: Array<Record<string, string>> } }>);
  const pendingLine = (pendingLineCheck.result?.lines ?? []).find(
    (line) => line.currency === token.currency_code && line.account === token.issuer,
  );
  if (pendingLine && Number(pendingLine.balance) !== 0) {
    throw new Error(`Dev tokens must be in escrow, not in the wallet: ${pendingLine.balance}`);
  }
  console.log('PASS the dev tokens are in escrow, not in the dev wallet, while the escrow is locked.');

  /* 4b. Escrow release -> tokens drop into the wallet */
  const released = await waitForMessage(
    'escrow released',
    (m) => m.text.includes('Escrow released'),
    confirmMark,
    120_000,
  );
  if (!released.text.includes('5,000,000 BOTSPK')) {
    throw new Error(`Escrow released message is missing the token amount.\n${released.text}`);
  }
  db = new DatabaseSync(DB_PATH);
  const finishedEscrow = db
    .prepare('SELECT * FROM dev_escrows WHERE token_id = ?')
    .get(tokenId) as Record<string, string | number> | undefined;
  if (finishedEscrow?.status !== 'finished' || !finishedEscrow.finish_tx_hash) {
    throw new Error('Escrow was not marked finished with a release transaction.');
  }
  const lineCheck = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'account_lines',
      params: [{ account: botAddress, peer: token.issuer, ledger_index: 'validated' }],
    }),
  }).then((r) => r.json() as Promise<{ result?: { lines?: Array<Record<string, string>> } }>);
  const tokenLine = (lineCheck.result?.lines ?? []).find(
    (line) => line.currency === token.currency_code && line.account === token.issuer,
  );
  if (!tokenLine || Number(tokenLine.balance) !== 5_000_000) {
    throw new Error(`Dev tokens did not reach the wallet after escrow release: ${tokenLine?.balance ?? 'none'}`);
  }
  console.log('PASS dev escrow released at the release time and the dev tokens are in the wallet.');

  /* 5. Edit name via Telegram */
  from = mark();
  await click(`edit:menu:${tokenId}`, success.message_id);
  const editMenu = await waitForMessage('edit menu', (m) => m.text.includes('Edit $BOTSPK'), from);
  from = mark();
  await click(`edit:field:${tokenId}:name`, editMenu.message_id);
  await waitForMessage('edit name prompt', (m) => m.text.includes('Send the new token <b>name</b>'), from);
  await userText('Ember Bot Spark Renamed');
  await waitForMessage('edit saved', (m) => m.text.includes('Metadata updated for $BOTSPK'), from);
  const edited = db.prepare('SELECT name, ticker FROM tokens WHERE id = ?').get(tokenId) as Record<string, string>;
  if (edited.name !== 'Ember Bot Spark Renamed' || edited.ticker !== 'BOTSPK') {
    throw new Error('Bot edit did not save the new name correctly.');
  }
  console.log('PASS metadata edited from Telegram.');

  /* 5b. Live TOML Worker lists the token when sync is on */
  if (TOML_SYNC_KEY) {
    const domain = LAUNCH_DOMAIN;
    const tomlUrl = `https://${domain}/.well-known/xrp-ledger.toml`;
    let toml = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await fetch(tomlUrl, { headers: { 'Cache-Control': 'no-cache' } });
      if (response.ok) {
        toml = await response.text();
        if (toml.includes('name = "Ember Bot Spark Renamed"')) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    for (const expected of [
      '[[ISSUERS]]',
      `address = "${token.issuer}"`,
      'name = "Ember Launchpad"',
      `icon = "https://${domain}/brand/ember.png"`,
      '[[ACCOUNTS]]',
      '[[TOKENS]]',
      'name = "Ember Bot Spark Renamed"',
      `currency = "${token.currency_code}"`,
      `icon = "https://${domain}/logo/testnet/${token.issuer}"`,
      'url = "https://t.me/Emberlaunchbot"',
    ]) {
      if (!toml.includes(expected)) {
        throw new Error(`TOML is missing ${expected}.\n${toml.slice(0, 1200)}`);
      }
    }
    const tokenLogo = await fetch(`https://${domain}/logo/testnet/${token.issuer}`);
    if (!tokenLogo.ok || !(tokenLogo.headers.get('content-type') ?? '').startsWith('image/')) {
      throw new Error(`Token logo from the Worker is not an image: HTTP ${tokenLogo.status}`);
    }
    console.log(`PASS ${tomlUrl} lists the issuer as Ember Launchpad with its logo and the token with its own name, currency and logo.`);
  } else {
    console.log('SKIP live TOML check (set SMOKE_TOML_SYNC_KEY to test the Worker).');
  }

  /* 6. /fees, /mytokens */
  from = mark();
  await userText('/fees');
  const feesMessage = await waitForMessage('fees', (m) => m.text.includes('Launch fees') && m.text.includes('Fees earned on Testnet'), from);
  if (!feesMessage.text.includes('<b>1 XRP</b>') || !feesMessage.text.includes(token.fee_address)) {
    throw new Error(`Fees message is missing the earned amount or fee wallet.\n${feesMessage.text}`);
  }
  from = mark();
  await userText('/mytokens');
  const tokensMessage = await waitForMessage('my tokens', (m) => m.text.includes('Your tokens on Testnet'), from);
  if (!tokensMessage.text.includes('$BOTSPK')) throw new Error('/mytokens does not list the new token.');
  console.log('PASS /fees shows 1 XRP earned and /mytokens lists the token.');

  /* 7. /sniper -> Show keys */
  from = mark();
  await userText('/sniper');
  const sniperMessage = await waitForMessage('sniper screen', (m) => m.text.includes('Ember sniper'), from);
  if (!findButton(sniperMessage, 'sniper:keys')) throw new Error('/sniper has no Show keys button for the owner.');
  from = mark();
  await click('sniper:keys', sniperMessage.message_id);
  const keysMessage = await waitForMessage('sniper keys', (m) => m.text.includes('Sniper wallet keys'), from);
  const sniperPhrase = /12-word phrase:\s*<code>([a-z ]+)<\/code>/i.exec(keysMessage.text);
  if (!sniperPhrase || sniperPhrase[1].trim().split(/\s+/).length !== 12) {
    throw new Error('Sniper keys message has no 12-word phrase.');
  }
  const sniperKey = /Private key:\s*<code>([0-9A-Fa-f]+)<\/code>/.exec(keysMessage.text);
  if (!sniperKey || sniperKey[1].length < 64) {
    throw new Error('Sniper keys message has no private key.');
  }
  console.log('PASS /sniper shows the Show keys button and the sniper wallet keys.');

  /* 8. Trade: paste CA -> position -> sell 25% -> buy 1 XRP */
  from = mark();
  await userText(token.issuer);
  const positionMessage = await waitForMessage('position after CA', (m) => m.text.includes('$BOTSPK position'), from);
  for (const expected of [
    'Your tokens: <b>5,000,000 BOTSPK</b>',
    'Your XRP:',
    'Auto slippage: buy <b>10%</b> · sell <b>10%</b>',
  ]) {
    if (!positionMessage.text.includes(expected)) {
      throw new Error(`Position message is missing "${expected}".\n${positionMessage.text}`);
    }
  }
  if (!findButton(positionMessage, `trade:sell:${tokenId}:25`)) {
    throw new Error('Position message has no Sell 25% button.');
  }
  console.log('PASS pasted CA shows the token position and the auto slippage.');

  from = mark();
  await userText('/lock');
  await waitForMessage('keys locked before sell', (m) => m.text.includes('Keys locked'), from);
  from = mark();
  await click(`trade:sell:${tokenId}:25`, positionMessage.message_id);
  await waitForMessage('sell unlock prompt', (m) => m.text.includes('Unlock your wallet'), from);
  from = mark();
  await userText(botPhrase);
  const soldMessage = await waitForMessage('sell result', (m) => m.text.includes('<b>Sold $BOTSPK</b>'), from, 60_000);
  if (!soldMessage.text.includes('Min received (slippage 10%)')) {
    throw new Error('Sell result does not show the auto sell slippage.');
  }
  from = mark();
  await click(`trade:pos:${tokenId}`, soldMessage.message_id);
  const afterSell = await waitForMessage(
    'position after sell',
    (m) => m.text.includes('$BOTSPK position') && m.text.includes('3,750,000'),
    from,
  );
  console.log('PASS sold 25% of the token holding with the auto sell slippage.');

  from = mark();
  await click(`trade:buy:${tokenId}`, afterSell.message_id);
  await waitForMessage('buy prompt', (m) => m.text.includes('<b>Buy $BOTSPK</b>'), from);
  from = mark();
  await userText('1');
  const boughtMessage = await waitForMessage('buy result', (m) => m.text.includes('<b>Bought $BOTSPK</b>'), from, 60_000);
  if (!boughtMessage.text.includes('Min received (slippage 10%)')) {
    throw new Error('Buy result does not show the auto buy slippage.');
  }
  if (!boughtMessage.text.includes('Your BOTSPK:')) throw new Error('Buy result does not show the new token balance.');
  console.log('PASS bought the token with 1 XRP and the auto buy slippage.');

  /* 8b. Second user buys -> the developer earns 0.5% */
  let traderFrom = mark();
  await userTextAs(TRADER_ID, '/start');
  const traderStart = await waitForMessage(
    'trader start',
    (m) => m.chat_id === TRADER_ID && m.text.includes('Ember on XRPL'),
    traderFrom,
  );
  traderFrom = mark();
  await clickAs(TRADER_ID, 'menu:wallet', traderStart.message_id);
  const traderWalletMessage = await waitForMessage(
    'trader wallet',
    (m) => m.chat_id === TRADER_ID && m.text.includes('Wallet created'),
    traderFrom,
  );
  const traderPhrase = /12-word phrase:\s*<code>([a-z ]+)<\/code>/i.exec(traderWalletMessage.text)?.[1]?.trim();
  if (!traderPhrase) throw new Error('Trader wallet message has no 12-word phrase.');
  const traderWallet = Wallet.fromMnemonic(traderPhrase);
  const traderClient = new Client('wss://s.altnet.rippletest.net:51233');
  await traderClient.connect();
  try {
    await traderClient.fundWallet(traderWallet);
    console.log(`Trader wallet ${traderWallet.address} funded from the faucet.`);
  } finally {
    await traderClient.disconnect();
  }
  traderFrom = mark();
  await userTextAs(TRADER_ID, token.issuer);
  const traderPosition = await waitForMessage(
    'trader position',
    (m) => m.chat_id === TRADER_ID && m.text.includes('$BOTSPK position'),
    traderFrom,
  );
  if (!traderPosition.text.includes('Your tokens: <b>0 BOTSPK</b>')) {
    throw new Error('Trader position should start at 0 tokens.');
  }
  traderFrom = mark();
  await clickAs(TRADER_ID, `trade:buyq:${tokenId}:1`, traderPosition.message_id);
  const traderBuy = await waitForMessage(
    'trader buy',
    (m) => m.chat_id === TRADER_ID && m.text.includes('<b>Bought $BOTSPK</b>'),
    traderFrom,
    60_000,
  );
  if (!traderBuy.text.includes('Dev fee (0.5%): <b>0.005 XRP</b> to the dev wallet')) {
    throw new Error(`Trader buy does not show the 0.5% dev fee.\n${traderBuy.text}`);
  }
  const earningRow = db
    .prepare("SELECT * FROM dev_earnings WHERE owner = ? AND side = 'buy' ORDER BY created_at DESC LIMIT 1")
    .get(botAddress) as Record<string, string | number> | undefined;
  if (!earningRow || String(earningRow.fee_drops) !== '5000' || earningRow.ticker !== 'BOTSPK') {
    throw new Error('Dev earning row is missing or has the wrong fee (expected 5000 drops).');
  }
  if (String(earningRow.trader_telegram_user_id) !== String(TRADER_ID) || !earningRow.tx_hash) {
    throw new Error('Dev earning row does not show the trader or the payment transaction.');
  }
  from = mark();
  await userText('/earnings');
  const earningsMessage = await waitForMessage(
    'developer earnings',
    (m) => m.chat_id === USER_ID && m.text.includes('Developer earnings on Testnet'),
    from,
  );
  if (!earningsMessage.text.includes('Total: <b>0.005 XRP</b>') || !earningsMessage.text.includes('$BOTSPK')) {
    throw new Error(`Developer earnings screen is wrong.\n${earningsMessage.text}`);
  }
  const devWalletBalance = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'tx', params: [{ transaction: earningRow.tx_hash }] }),
  }).then((r) => r.json() as Promise<{ result?: Record<string, unknown> }>);
  if (
    devWalletBalance.result?.Destination !== botAddress ||
    String(devWalletBalance.result?.Amount) !== '5000'
  ) {
    throw new Error('Dev fee payment transaction does not match the 5000 drop payment to the dev wallet.');
  }
  console.log('PASS another user bought the token, the dev earned 0.5% (0.005 XRP), and /earnings shows it.');

  /* 9. /escrow */
  from = mark();
  await userText('/escrow');
  const escrowsMessage = await waitForMessage('escrows', (m) => m.text.includes('Your escrows on Testnet'), from);
  if (!escrowsMessage.text.includes('$BOTSPK') || !escrowsMessage.text.includes('finished')) {
    throw new Error(`Escrow list is missing the released escrow.\n${escrowsMessage.text}`);
  }
  console.log('PASS /escrow lists the released dev escrow.');

  /* 10. Second launch: claim the dev tokens to the wallet (no escrow) */
  const fundClient = new Client('wss://s.altnet.rippletest.net:51233');
  await fundClient.connect();
  try {
    if (!faucetWallet) throw new Error('Faucet wallet is missing.');
    const prepared = await fundClient.autofill({
      TransactionType: 'Payment',
      Account: faucetWallet.address,
      Destination: botAddress,
      Amount: '25000000', // 25 XRP
    });
    const signed = faucetWallet.sign(prepared);
    const result = await fundClient.submitAndWait(signed.tx_blob);
    const code = (result.result as { meta?: { TransactionResult?: string } }).meta?.TransactionResult;
    if (code !== 'tesSUCCESS') throw new Error(`Second funding payment failed: ${code}`);
  } finally {
    await fundClient.disconnect();
  }

  from = mark();
  await userText('/launch');
  const claimMode = await waitForMessage('claim launch mode', (m) => m.text.includes('Choose how you want to launch'), from);
  await click('launch:mode:instant', claimMode.message_id);
  await waitForMessage('claim launch step 1', (m) => m.text.includes('Step 1 of 12') && m.text.includes('Instant launch'), from);
  await userText('Ember Claim Token');
  await waitForMessage('claim launch step 2', (m) => m.text.includes('Step 2 of 12'), from);
  await userText('BOTCLM');
  const claimDescPrompt = await waitForMessage('claim launch step 3', (m) => m.text.includes('Step 3 of 12'), from);
  from = mark();
  await click('flow:skip:description', claimDescPrompt.message_id);
  const claimSupply = await waitForMessage('claim launch step 4', (m) => m.text.includes('Step 4 of 12'), from);
  from = mark();
  await click('flow:supply:100000000', claimSupply.message_id);
  const claimLiq = await waitForMessage('claim launch step 5', (m) => m.text.includes('Step 5 of 12'), from);
  from = mark();
  await click('flow:liq:10', claimLiq.message_id);
  await waitForMessage('claim launch step 6', (m) => m.text.includes('Step 6 of 12'), from);
  from = mark();
  await userText('0.3');
  const claimDev = await waitForMessage('claim launch step 7', (m) => m.text.includes('Step 7 of 12'), from);
  from = mark();
  await click('flow:dev:5', claimDev.message_id);
  const claimEscrow = await waitForMessage('claim launch step 8', (m) => m.text.includes('Step 8 of 12'), from);
  from = mark();
  await click('flow:escrow:claim', claimEscrow.message_id);
  const claimLogo = await waitForMessage('claim launch step 9', (m) => m.text.includes('Step 9 of 12'), from);
  from = mark();
  await click('flow:skip:logo', claimLogo.message_id);
  const claimWeb = await waitForMessage('claim launch step 10', (m) => m.text.includes('Step 10 of 12'), from);
  from = mark();
  await click('flow:skip:website', claimWeb.message_id);
  const claimTw = await waitForMessage('claim launch step 11', (m) => m.text.includes('Step 11 of 12'), from);
  from = mark();
  await click('flow:skip:twitter', claimTw.message_id);
  const claimTg = await waitForMessage('claim launch step 12', (m) => m.text.includes('Step 12 of 12'), from);
  from = mark();
  await click('flow:skip:telegram', claimTg.message_id);
  const claimStart = mark();
  const claimConfirm = await waitForMessage(
    'claim confirm',
    (m) => m.text.includes('Final check: launch $BOTCLM?') && m.text.includes('You have enough XRP'),
    claimStart,
  );
  if (!claimConfirm.text.includes('Dev tokens: claim to your wallet at launch')) {
    throw new Error(`Claim confirm summary is wrong.\n${claimConfirm.text}`);
  }
  if (claimConfirm.text.includes('escrow until')) throw new Error('Claim launch should not show an escrow.');
  await click('flow:confirm', claimConfirm.message_id);
  const claimSuccess = await waitForMessage(
    'claim launch success',
    (m) => m.text.includes('$BOTCLM is live on Testnet'),
    claimStart,
    140_000,
  );
  if (!claimSuccess.text.includes('Dev tokens claimed:')) {
    throw new Error(`Claim launch success message is missing the claimed dev tokens.\n${claimSuccess.text}`);
  }
  const claimEditButton = claimSuccess.keyboard.flat().find((b) => b.callback_data?.startsWith('edit:menu:'));
  if (!claimEditButton?.callback_data) throw new Error('Claim success message has no Edit metadata button.');
  const claimTokenId = claimEditButton.callback_data.slice('edit:menu:'.length);
  db = new DatabaseSync(DB_PATH);
  const claimToken = db.prepare('SELECT * FROM tokens WHERE id = ?').get(claimTokenId) as
    | Record<string, string>
    | undefined;
  if (!claimToken) throw new Error('Claim launch token was not saved.');
  const claimTxs = JSON.parse(claimToken.txs_json) as Record<string, string>;
  if (claimTxs.devEscrow) {
    throw new Error('Claim launch should not create an escrow.');
  }
  if (!claimTxs.issuerLock) {
    throw new Error('Claim launch is missing the issuer lock transaction that allows token escrow.');
  }
  if (!claimTxs.issueDev) throw new Error('Claim launch has no dev token payment.');
  const claimLineCheck = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'account_lines',
      params: [{ account: botAddress, peer: claimToken.issuer, ledger_index: 'validated' }],
    }),
  }).then((r) => r.json() as Promise<{ result?: { lines?: Array<Record<string, string>> } }>);
  const claimLine = (claimLineCheck.result?.lines ?? []).find(
    (line) => line.currency === claimToken.currency_code && line.account === claimToken.issuer,
  );
  if (!claimLine || Number(claimLine.balance) !== 5_000_000) {
    throw new Error(`Claimed dev tokens are not in the wallet: ${claimLine?.balance ?? 'none'}`);
  }
  console.log('PASS claim launch sent the dev tokens to the dev wallet with no escrow.');

  /* 11. Third launch: Claim later -> tokens hang in escrow, hidden from holders -> claim in My tokens */
  const laterClient = new Client('wss://s.altnet.rippletest.net:51233');
  await laterClient.connect();
  try {
    if (!faucetWallet) throw new Error('Faucet wallet is missing.');
    const prepared = await laterClient.autofill({
      TransactionType: 'Payment',
      Account: faucetWallet.address,
      Destination: botAddress,
      Amount: '20000000', // 20 XRP
    });
    const signed = faucetWallet.sign(prepared);
    const result = await laterClient.submitAndWait(signed.tx_blob);
    const code = (result.result as { meta?: { TransactionResult?: string } }).meta?.TransactionResult;
    if (code !== 'tesSUCCESS') throw new Error(`Third funding payment failed: ${code}`);
  } finally {
    await laterClient.disconnect();
  }

  from = mark();
  await userText('/launch');
  const laterMode = await waitForMessage('later launch mode', (m) => m.text.includes('Choose how you want to launch'), from);
  await click('launch:mode:instant', laterMode.message_id);
  await waitForMessage('later launch step 1', (m) => m.text.includes('Step 1 of 12'), from);
  await userText('Ember Later Token');
  await waitForMessage('later launch step 2', (m) => m.text.includes('Step 2 of 12'), from);
  await userText('BOTLAT');
  const laterDesc = await waitForMessage('later launch step 3', (m) => m.text.includes('Step 3 of 12'), from);
  from = mark();
  await click('flow:skip:description', laterDesc.message_id);
  const laterSupply = await waitForMessage('later launch step 4', (m) => m.text.includes('Step 4 of 12'), from);
  from = mark();
  await click('flow:supply:100000000', laterSupply.message_id);
  const laterLiq = await waitForMessage('later launch step 5', (m) => m.text.includes('Step 5 of 12'), from);
  from = mark();
  await click('flow:liq:10', laterLiq.message_id);
  await waitForMessage('later launch step 6', (m) => m.text.includes('Step 6 of 12'), from);
  from = mark();
  await userText('0.3');
  const laterDev = await waitForMessage('later launch step 7', (m) => m.text.includes('Step 7 of 12'), from);
  from = mark();
  await click('flow:dev:5', laterDev.message_id);
  const laterEscrow = await waitForMessage('later launch step 8', (m) => m.text.includes('Step 8 of 12'), from);
  const laterButton = findButton(laterEscrow, 'flow:escrow:later');
  if (!laterButton || !laterButton.text.includes('Claim later')) {
    throw new Error('Dev tokens step has no Claim later button.');
  }
  from = mark();
  await click('flow:escrow:later', laterEscrow.message_id);
  const laterLogo = await waitForMessage('later launch step 9', (m) => m.text.includes('Step 9 of 12'), from);
  from = mark();
  await click('flow:skip:logo', laterLogo.message_id);
  const laterWeb = await waitForMessage('later launch step 10', (m) => m.text.includes('Step 10 of 12'), from);
  from = mark();
  await click('flow:skip:website', laterWeb.message_id);
  const laterTw = await waitForMessage('later launch step 11', (m) => m.text.includes('Step 11 of 12'), from);
  from = mark();
  await click('flow:skip:twitter', laterTw.message_id);
  const laterTg = await waitForMessage('later launch step 12', (m) => m.text.includes('Step 12 of 12'), from);
  from = mark();
  await click('flow:skip:telegram', laterTg.message_id);
  const laterStart = mark();
  const laterConfirm = await waitForMessage(
    'later confirm',
    (m) => m.text.includes('Final check: launch $BOTLAT?') && m.text.includes('You have enough XRP'),
    laterStart,
  );
  if (!laterConfirm.text.includes('Dev tokens: locked on-chain until you claim in My tokens')) {
    throw new Error(`Claim later confirm summary is wrong.\n${laterConfirm.text}`);
  }
  if (laterConfirm.text.includes('escrow until')) throw new Error('Claim later should not show a timed escrow.');
  await click('flow:confirm', laterConfirm.message_id);
  const laterSuccess = await waitForMessage(
    'later launch success',
    (m) => m.text.includes('$BOTLAT is live on Testnet'),
    laterStart,
    140_000,
  );
  if (!laterSuccess.text.includes('Dev tokens locked for later:')) {
    throw new Error(`Claim later success message is missing the locked dev tokens.\n${laterSuccess.text}`);
  }
  if (!laterSuccess.text.includes('hidden from holder lists')) {
    throw new Error(`Claim later success message does not say the tokens are hidden.\n${laterSuccess.text}`);
  }
  const laterEditButton = laterSuccess.keyboard.flat().find((b) => b.callback_data?.startsWith('edit:menu:'));
  if (!laterEditButton?.callback_data) throw new Error('Claim later success message has no Edit metadata button.');
  const laterTokenId = laterEditButton.callback_data.slice('edit:menu:'.length);
  db = new DatabaseSync(DB_PATH);
  const laterToken = db.prepare('SELECT * FROM tokens WHERE id = ?').get(laterTokenId) as
    | Record<string, string>
    | undefined;
  if (!laterToken) throw new Error('Claim later token was not saved.');
  const laterTxs = JSON.parse(laterToken.txs_json) as Record<string, string>;
  for (const key of ['issuerLock', 'devTrust', 'issueDev', 'devEscrow']) {
    if (!laterTxs[key]) throw new Error(`Claim later launch is missing the ${key} transaction.`);
  }
  let claimRow = db.prepare('SELECT * FROM dev_claims WHERE token_id = ?').get(laterTokenId) as
    | Record<string, string | number>
    | undefined;
  if (!claimRow) throw new Error('Claim later row was not saved in dev_claims.');
  if (String(claimRow.amount) !== '5000000') throw new Error('Claim later amount is not the 5% dev claim.');
  if (claimRow.status !== 'pending' || claimRow.owner !== botAddress) {
    throw new Error('Claim later row should be pending for the creator wallet.');
  }
  if (claimRow.create_tx_hash !== laterTxs.devEscrow) {
    throw new Error('Claim later row does not match the escrow transaction.');
  }
  if (!claimRow.escrow_sequence || !claimRow.escrow_condition || !claimRow.encrypted_fulfillment) {
    throw new Error('Claim later row is missing the escrow sequence, condition or claim key.');
  }

  const escrowObjects = await fetch('https://s.altnet.rippletest.net:51234', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'account_objects',
      params: [{ account: botAddress, type: 'escrow', ledger_index: 'validated' }],
    }),
  }).then((r) => r.json() as Promise<{ result?: { account_objects?: Array<Record<string, unknown>> } }>);
  const escrowObject = (escrowObjects.result?.account_objects ?? []).find(
    (obj) =>
      obj.Condition === claimRow.escrow_condition &&
      Number(obj.CancelAfter) === 0xffffffff &&
      (obj.Amount as Record<string, string> | undefined)?.value === '5000000',
  );
  if (!escrowObject) {
    throw new Error('Claim later escrow object with the saved condition is not on-chain.');
  }

  // The creators balance in the holders list is the issuer trust line for the bot wallet.
  // A zero balance means the tokens are not in the wallet and not in the holders list.
  const readHolderBalance = async (issuer: string, currencyCode: string): Promise<number> => {
    const response = await fetch('https://s.altnet.rippletest.net:51234', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: 'account_lines',
        params: [{ account: issuer, ledger_index: 'validated', limit: 400 }],
      }),
    }).then((r) => r.json() as Promise<{ result?: { lines?: Array<Record<string, string>> } }>);
    const line = (response.result?.lines ?? []).find(
      (entry) => entry.account === botAddress && entry.currency === currencyCode,
    );
    return line ? Math.abs(Number(line.balance)) : 0;
  };
  const balanceBefore = await readHolderBalance(laterToken.issuer, laterToken.currency_code);
  if (balanceBefore !== 0) {
    throw new Error(`Dev tokens must not be in the wallet or the holders list before claim: ${balanceBefore}`);
  }
  console.log('PASS Claim later holds the dev tokens in a pending on-chain escrow; they are not in the wallet and not in the holders list.');

  /* 11b. Claim from My tokens */
  const myTokensButton = findButton(laterSuccess, 'menu:tokens');
  if (!myTokensButton || !myTokensButton.text.includes('My tokens')) {
    throw new Error('Claim later success message has no My tokens button.');
  }
  from = mark();
  await click('menu:tokens', laterSuccess.message_id);
  const laterMyTokens = await waitForMessage('my tokens with pending claim', (m) => m.text.includes('Unclaimed dev allocation'), from);
  if (!laterMyTokens.text.includes('Unclaimed dev allocation: <b>5,000,000 $BOTLAT</b>')) {
    throw new Error(`My tokens does not show the unclaimed dev allocation.\n${laterMyTokens.text}`);
  }
  const claimButton = findButton(laterMyTokens, `devclaim:${claimRow.id}`);
  if (!claimButton || !claimButton.text.includes('Claim 5,000,000 $BOTLAT')) {
    throw new Error('My tokens has no Claim button for the pending dev allocation.');
  }
  from = mark();
  await userText('/lock');
  await waitForMessage('keys locked before claim', (m) => m.text.includes('Keys locked'), from);
  from = mark();
  await click(`devclaim:${claimRow.id}`, laterMyTokens.message_id);
  await waitForMessage('claim unlock prompt', (m) => m.text.includes('Unlock your wallet'), from);
  from = mark();
  await userText(botPhrase);
  const claimedMessage = await waitForMessage('dev tokens claimed', (m) => m.text.includes('<b>Dev tokens claimed</b>'), from, 90_000);
  if (!claimedMessage.text.includes('5,000,000 $BOTLAT')) {
    throw new Error(`Claim result is missing the token amount.\n${claimedMessage.text}`);
  }
  db = new DatabaseSync(DB_PATH);
  claimRow = db.prepare('SELECT * FROM dev_claims WHERE id = ?').get(claimRow.id) as
    | Record<string, string | number>
    | undefined;
  if (claimRow?.status !== 'claimed' || !claimRow.claim_tx_hash) {
    throw new Error('Claim later row was not marked claimed with a transaction hash.');
  }
  const claimTx = await rpcTx(String(claimRow.claim_tx_hash));
  const claimTxMeta = claimTx.meta as { TransactionResult?: string } | undefined;
  if (
    claimTx.TransactionType !== 'EscrowFinish' ||
    claimTx.Account !== botAddress ||
    claimTxMeta?.TransactionResult !== 'tesSUCCESS' ||
    claimTx.validated !== true
  ) {
    throw new Error('Claim transaction is not a validated EscrowFinish from the creator wallet.');
  }
  const balanceAfter = await readHolderBalance(laterToken.issuer, laterToken.currency_code);
  if (balanceAfter !== 5_000_000) {
    throw new Error(`Dev tokens are not in the wallet and the holders list after claim: ${balanceAfter}`);
  }
  from = mark();
  await userText('/mytokens');
  const laterTokensAgain = await waitForMessage(
    'my tokens after claim',
    (m) => m.text.includes('$BOTLAT') && m.text.includes('Dev allocation claimed to your wallet.'),
    from,
  );
  if (findButton(laterTokensAgain, `devclaim:${claimRow.id}`)) {
    throw new Error('My tokens still shows the Claim button after the claim.');
  }
  console.log('PASS Claim in My tokens released the dev tokens; they are now in the wallet and in the holders list.');

  /* 12. Presale flow: create, contribute, fill, launch, alerts, refund path */
  console.log('\n--- Presale flow: create, contribute, fill, launch, group alerts, refund ---');
  const reserveBase = BigInt(1_000_000);
  const reserveInc = BigInt(200_000);
  const spendableAfterReserve = (balance: bigint, ownerCount: bigint) => balance - (reserveBase + ownerCount * reserveInc);
  const balanceOf = async (address: string) => (await accountDrops(address)).balance;
  const ensureDevSpendable = async (targetDrops: bigint) => {
    const info = await accountDrops(botAddress);
    const spendable = spendableAfterReserve(info.balance, info.ownerCount);
    if (spendable >= targetDrops) return;
    const topUp = targetDrops - (spendable > 0n ? spendable : 0n) + BigInt(2_000_000);
    await sendFromFaucet(botAddress, topUp);
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const after = await accountDrops(botAddress);
      if (spendableAfterReserve(after.balance, after.ownerCount) >= targetDrops) break;
    }
    console.log(`Faucet sent ${Number(topUp) / 1_000_000} XRP to the dev wallet for the presale.`);
  };
  const readLineBalance = async (address: string, issuer: string, currency: string) => {
    const result = await rpcRequest('account_lines', [{ account: address, peer: issuer, ledger_index: 'validated' }]);
    const lines = (result.lines ?? []) as Array<{ currency: string; account: string; balance: string }>;
    const line = lines.find((entry) => entry.currency === currency && entry.account === issuer);
    return line ? Number(line.balance) : 0;
  };
  const assertIncludes = (label: string, text: string, expectedList: string[]) => {
    for (const expected of expectedList) {
      if (!text.includes(expected)) throw new Error(`${label} is missing "${expected}".\n${text}`);
    }
  };

  await ensureDevSpendable(BigInt(20_000_000));
  const presaleMark = mark();

  /* 12a. Create presale 1: dev 20%, investors 40%, pool 40%; goal 20 XRP, soft cap 10 XRP, 6 hours, 2 weeks lock */
  from = mark();
  await userText('/launch');
  const preMode = await waitForMessage('presale mode', (m) => m.text.includes('Choose how you want to launch'), from);
  await click('launch:mode:presale', preMode.message_id);
  await waitForMessage('presale step 1', (m) => m.text.includes('<b>New presale launch on Testnet</b>') && m.text.includes('Presale step 1'), from);
  await userText('Ember Presale Token');
  await waitForMessage('presale step 2', (m) => m.text.includes('Step 2 of 12'), from);
  await userText('BOTPRE');
  const preDesc = await waitForMessage('presale step 3', (m) => m.text.includes('Step 3 of 12'), from);
  from = mark();
  await click('flow:skip:description', preDesc.message_id);
  const preSupply = await waitForMessage('presale step 4', (m) => m.text.includes('Presale step 4'), from);
  from = mark();
  await click('flow:supply:100000000', preSupply.message_id);
  const preDev = await waitForMessage('presale step 5', (m) => m.text.includes('Presale step 5') && m.text.includes('dev allocation'), from);
  from = mark();
  await click('flow:dev:20', preDev.message_id);
  await waitForMessage('presale step 6', (m) => m.text.includes('Presale step 6') && m.text.includes('funding goal'), from);
  await userText('20');
  await waitForMessage('presale step 7', (m) => m.text.includes('Presale step 7') && m.text.includes('soft cap'), from);
  await userText('10');
  const preDur = await waitForMessage('presale step 8', (m) => m.text.includes('Presale step 8'), from);
  from = mark();
  await click('presale:dur:6', preDur.message_id);
  const preLock = await waitForMessage('presale step 9', (m) => m.text.includes('Presale step 9'), from);
  if (!findButton(preLock, 'presale:lock:14') || !findButton(preLock, 'presale:lock:30')) {
    throw new Error('Presale lock step does not offer 2 weeks and 1 month.');
  }
  from = mark();
  await click('presale:lock:14', preLock.message_id);
  const preLogo = await waitForMessage('presale logo step', (m) => m.text.includes('Presale step 10'), from);
  from = mark();
  await userPhoto();
  await waitForMessage('presale logo saved', (m) => m.text.includes('Logo saved.'), from);
  const preWeb = await waitForMessage('presale website step', (m) => m.text.includes('Presale step 11'), from);
  from = mark();
  await click('flow:skip:website', preWeb.message_id);
  const preTw = await waitForMessage('presale twitter step', (m) => m.text.includes('Presale step 12'), from);
  from = mark();
  await click('flow:skip:twitter', preTw.message_id);
  const preTg = await waitForMessage('presale telegram step', (m) => m.text.includes('Presale step 13'), from);
  from = mark();
  await click('flow:skip:telegram', preTg.message_id);
  const preConfirm = await waitForMessage('presale confirm', (m) => m.text.includes('Final check: create the $BOTPRE presale?'), from);
  assertIncludes('Presale confirm', preConfirm.text, [
    'Service fee (to fee wallet): <b>2 XRP</b>',
    'Dev allocation: <b>20%</b> · 20,000,000 BOTPRE',
    'Dev lock: <b>2 weeks</b> after the token goes live',
    'Presale investors: <b>40%</b> · 40,000,000 BOTPRE',
    'AMM pool: <b>40%</b> · 40,000,000 BOTPRE',
    'Funding goal: <b>20 XRP</b>',
    'Soft cap: <b>10 XRP</b>',
    'Presale duration: <b>6 hours</b>',
    'Token goes live: <b>1 hour after the presale ends</b>',
  ]);
  if (!findButton(preConfirm, 'presale:confirm')) throw new Error('Presale confirm message has no create button.');
  console.log('PASS presale steps collected; split, 2 XRP fee, lock, goal, soft cap and go-live delay show on the confirm screen.');

  from = mark();
  await userText('/lock');
  await waitForMessage('keys locked before presale', (m) => m.text.includes('Keys locked'), from);
  from = mark();
  await click('presale:confirm', preConfirm.message_id);
  await waitForMessage('presale unlock prompt', (m) => m.text.includes('Unlock your wallet'), from);
  from = mark();
  await userText(botPhrase);
  const presaleLiveMsg = await waitForMessage('presale live', (m) => m.text.includes('<b>Presale live: $BOTPRE</b>'), from, 150_000);
  assertIncludes('Presale live message', presaleLiveMsg.text, [
    'Name: Ember Presale Token',
    'Goal: <b>20 XRP</b>',
    'Soft cap: 10 XRP',
    'Service fee paid: <b>2 XRP</b>',
    'locked 2 weeks after launch',
    'Investors: 40% · AMM pool: 40%',
  ]);

  db = new DatabaseSync(DB_PATH);
  let preRow = db.prepare("SELECT * FROM presales WHERE ticker = 'BOTPRE'").get() as Record<string, string | number | null> | undefined;
  if (!preRow) throw new Error('Presale row was not saved.');
  const presaleId = String(preRow.id);
  if (preRow.status !== 'live') throw new Error(`Presale status should be live, got ${preRow.status}.`);
  if (preRow.network !== 'testnet' || Number(preRow.dev_percent) !== 20 || Number(preRow.goal_drops) !== 20_000_000) {
    throw new Error('Presale row does not match the confirm data.');
  }
  if (Number(preRow.soft_cap_drops) !== 10_000_000 || String(preRow.raised_drops) !== '0' || Number(preRow.dev_lock_days) !== 14) {
    throw new Error('Presale soft cap, raised amount or lock is wrong.');
  }
  if (Number(preRow.ends_at) <= Math.floor(Date.now() / 1000)) throw new Error('Presale end time is not in the future.');
  const preSetup = JSON.parse(String(preRow.txs_json)) as Record<string, string>;
  const preFeeTx = await rpcTx(preSetup.feePayment);
  const preFeeMeta = preFeeTx.meta as { TransactionResult?: string } | undefined;
  if (
    preFeeTx.TransactionType !== 'Payment' ||
    preFeeTx.Account !== botAddress ||
    preFeeTx.Destination !== token.fee_address ||
    String(preFeeTx.Amount) !== '2000000' ||
    preFeeMeta?.TransactionResult !== 'tesSUCCESS' ||
    preFeeTx.validated !== true
  ) {
    throw new Error('Presale service fee is not a validated 2 XRP payment to the fee wallet.');
  }
  const preLiveAlert = await waitForMessage(
    'presale live group alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale live: $BOTPRE'),
    presaleMark,
  );
  assertIncludes('Presale live group alert', preLiveAlert.text, [
    'Live — contributions are open',
    'Goal: <b>20 XRP</b> · Soft cap: 10 XRP',
    'Dev: <b>20%</b> · locked 2 weeks after launch',
    'Presale investors: <b>40%</b> · AMM pool: <b>40%</b>',
    `Issuer: <code>${preRow.issuer}</code>`,
    `Escrow: <code>${preRow.escrow}</code>`,
    'Contribute in',
  ]);
  console.log('PASS presale created from the bot: 2 XRP fee paid, escrow live, group alert posted.');

  /* 12b. Contributors: TRADER sends 5 XRP (25%) and 5 XRP (50%); TRADER2 sends 10 XRP (100%) */
  from = mark();
  await userTextAs(TRADER_ID, '/presales');
  const preList = await waitForMessage('presales list', (m) => m.chat_id === TRADER_ID && m.text.includes('Presales on Testnet'), from);
  assertIncludes('Presales list', preList.text, [
    'Total XRP raised in presales: <b>0 XRP</b>',
    'Projects launched with presales: <b>0</b>',
    'Live presales: <b>1</b>',
    '$BOTPRE — Ember Presale Token',
  ]);
  const preListButton = findButton(preList, `presale:view:${presaleId}`);
  if (!preListButton || !preListButton.text.includes('$BOTPRE')) throw new Error('/presales has no button for the live presale.');

  from = mark();
  await userTextAs(TRADER_ID, '/lock');
  await waitForMessage('trader keys locked', (m) => m.chat_id === TRADER_ID && m.text.includes('Keys locked'), from);
  from = mark();
  await clickAs(TRADER_ID, `presale:view:${presaleId}`, preList.message_id);
  const preDetail = await waitForMessage(
    'presale detail',
    (m) =>
      m.chat_id === TRADER_ID &&
      m.text.includes('<b>$BOTPRE — Ember Presale Token</b>') &&
      m.text.includes('Raised: <b>0 XRP</b> of 20 XRP goal (0%)'),
    from,
  );
  if (!findButton(preDetail, `presale:contribute:${presaleId}`)) throw new Error('Presale detail has no Contribute button.');
  from = mark();
  await clickAs(TRADER_ID, `presale:contribute:${presaleId}`, preDetail.message_id);
  await waitForMessage('contribute unlock prompt', (m) => m.chat_id === TRADER_ID && m.text.includes('Unlock your wallet'), from);
  from = mark();
  await userTextAs(TRADER_ID, traderPhrase);
  await waitForMessage(
    'contribute amount prompt',
    (m) => m.chat_id === TRADER_ID && m.text.includes('<b>Contribute to $BOTPRE</b>') && m.text.includes('Room left: <b>20 XRP</b>'),
    from,
  );
  from = mark();
  await userTextAs(TRADER_ID, '5');
  const contrib1 = await waitForMessage('contribution 25%', (m) => m.chat_id === TRADER_ID && m.text.includes('<b>Contribution confirmed: $BOTPRE</b>'), from, 60_000);
  assertIncludes('First contribution', contrib1.text, [
    'Sent: <b>5 XRP</b>',
    'Trust line opened for the token',
    'Presale raised: <b>5 / 20 XRP</b> (25%)',
    'Your total contribution: <b>5 XRP</b>',
  ]);
  const alert25 = await waitForMessage(
    'presale 25% group alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale 25% filled: $BOTPRE'),
    presaleMark,
  );
  assertIncludes('25% group alert', alert25.text, ['25% of the goal raised', 'Raised: <b>5 XRP</b> (25%)', 'Token goes live:']);

  from = mark();
  await clickAs(TRADER_ID, `presale:view:${presaleId}`, contrib1.message_id);
  const preDetail2 = await waitForMessage(
    'presale detail after 5 XRP',
    (m) =>
      m.chat_id === TRADER_ID &&
      m.text.includes('Raised: <b>5 XRP</b> of 20 XRP goal (25%)') &&
      m.text.includes('Your contribution: <b>5 XRP</b>'),
    from,
  );
  from = mark();
  await clickAs(TRADER_ID, `presale:contribute:${presaleId}`, preDetail2.message_id);
  await waitForMessage(
    'contribute amount prompt 2',
    (m) => m.chat_id === TRADER_ID && m.text.includes('<b>Contribute to $BOTPRE</b>') && m.text.includes('Room left: <b>15 XRP</b>'),
    from,
  );
  from = mark();
  await userTextAs(TRADER_ID, '5');
  const contrib2 = await waitForMessage('contribution 50%', (m) => m.chat_id === TRADER_ID && m.text.includes('<b>Contribution confirmed: $BOTPRE</b>'), from, 60_000);
  assertIncludes('Second contribution', contrib2.text, ['Presale raised: <b>10 / 20 XRP</b> (50%)', 'Your total contribution: <b>10 XRP</b>']);
  const alert50 = await waitForMessage(
    'presale 50% group alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale 50% filled: $BOTPRE'),
    presaleMark,
  );
  assertIncludes('50% group alert', alert50.text, ['50% of the goal raised', 'Raised: <b>10 XRP</b> (50%)']);
  console.log('PASS two bot contributions from the same wallet raised 10 XRP; 25% and 50% group alerts posted.');

  from = mark();
  await userTextAs(TRADER2_ID, '/start');
  const trader2Start = await waitForMessage('trader2 start', (m) => m.chat_id === TRADER2_ID && m.text.includes('Ember on XRPL'), from);
  from = mark();
  await clickAs(TRADER2_ID, 'menu:wallet', trader2Start.message_id);
  const trader2WalletMsg = await waitForMessage('trader2 wallet', (m) => m.chat_id === TRADER2_ID && m.text.includes('Wallet created'), from);
  const trader2Phrase = /12-word phrase:\s*<code>([a-z ]+)<\/code>/i.exec(trader2WalletMsg.text)?.[1]?.trim();
  if (!trader2Phrase) throw new Error('Trader2 wallet message has no 12-word phrase.');
  const trader2Wallet = Wallet.fromMnemonic(trader2Phrase);
  const trader2Client = new Client(TESTNET_WSS);
  await trader2Client.connect();
  try {
    await trader2Client.fundWallet(trader2Wallet);
  } finally {
    await trader2Client.disconnect();
  }
  from = mark();
  await userTextAs(TRADER2_ID, '/presales');
  const preList2 = await waitForMessage(
    'presales list for trader2',
    (m) =>
      m.chat_id === TRADER2_ID &&
      m.text.includes('Presales on Testnet') &&
      m.text.includes('$BOTPRE — Ember Presale Token') &&
      m.text.includes('10 / 20 XRP (50%)'),
    from,
  );
  from = mark();
  await clickAs(TRADER2_ID, `presale:view:${presaleId}`, preList2.message_id);
  const preDetail3 = await waitForMessage(
    'presale detail for trader2',
    (m) => m.chat_id === TRADER2_ID && m.text.includes('<b>$BOTPRE — Ember Presale Token</b>'),
    from,
  );
  from = mark();
  await clickAs(TRADER2_ID, `presale:contribute:${presaleId}`, preDetail3.message_id);
  await waitForMessage(
    'contribute amount prompt for trader2',
    (m) => m.chat_id === TRADER2_ID && m.text.includes('<b>Contribute to $BOTPRE</b>') && m.text.includes('Room left: <b>10 XRP</b>'),
    from,
  );
  from = mark();
  await userTextAs(TRADER2_ID, '10');
  const contrib3 = await waitForMessage('contribution 100%', (m) => m.chat_id === TRADER2_ID && m.text.includes('<b>Contribution confirmed: $BOTPRE</b>'), from, 60_000);
  assertIncludes('Filling contribution', contrib3.text, [
    'Sent: <b>10 XRP</b>',
    'Presale raised: <b>20 / 20 XRP</b> (100%)',
    'The presale is full. The token goes live at',
  ]);
  const alert100 = await waitForMessage(
    'presale 100% group alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale 100% filled: $BOTPRE'),
    presaleMark,
  );
  assertIncludes('100% group alert', alert100.text, ['100% of the goal raised', 'Raised: <b>20 XRP</b> (100%)', 'Token goes live:']);

  db = new DatabaseSync(DB_PATH);
  preRow = db.prepare('SELECT * FROM presales WHERE id = ?').get(presaleId) as Record<string, string | number | null>;
  if (preRow.status !== 'filled') throw new Error(`Presale should be filled, got ${preRow.status}.`);
  if (Number(preRow.raised_drops) !== 20_000_000) throw new Error('Filled presale raised amount is wrong.');
  if (Number(preRow.ends_at) !== Number(preRow.filled_at)) throw new Error('Early fill did not close the presale at the fill time.');
  const filledAt = Number(preRow.filled_at);
  if (Number(preRow.launch_at) !== filledAt + 3600) throw new Error('Launch time is not 1 hour after the fill time.');
  if (String(preRow.milestones) !== '25,50,100') throw new Error(`Milestones are wrong: ${preRow.milestones}`);
  console.log('PASS the goal closed the presale early; 25%, 50% and 100% alerts posted; launch is set 1 hour later.');

  /* 12c. Launch: move the launch time to the past so the monitor launches now */
  const escrowLaunchAt = filledAt - 10;
  db.prepare('UPDATE presales SET launch_at = ? WHERE id = ?').run(String(escrowLaunchAt), presaleId);
  const launchAlert = await waitForMessage(
    'presale launched group alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale launched: $BOTPRE'),
    presaleMark,
    180_000,
  );
  assertIncludes('Launched group alert', launchAlert.text, [
    'Live on the AMM — trading is open',
    'Pool liquidity: <b>20 XRP</b>',
    'Raised: <b>20 XRP</b> (100%)',
  ]);

  db = new DatabaseSync(DB_PATH);
  preRow = db.prepare('SELECT * FROM presales WHERE id = ?').get(presaleId) as Record<string, string | number | null>;
  if (preRow.status !== 'launched' || !preRow.token_id || !preRow.amm_create_hash) {
    throw new Error(`Presale did not reach launched: ${preRow.status} ${preRow.error ?? ''}`);
  }
  const preToken = db.prepare('SELECT * FROM tokens WHERE id = ?').get(String(preRow.token_id)) as Record<string, string | number> | undefined;
  if (!preToken) throw new Error('Presale token is not in the registry.');
  if (
    preToken.source !== 'presale' ||
    Number(preToken.fee_percent) !== 0 ||
    String(preToken.fee_xrp) !== '2' ||
    preToken.owner !== botAddress ||
    Number(preToken.pool_percent) !== 40 ||
    String(preToken.liquidity_xrp) !== '20'
  ) {
    throw new Error('Presale token registry row is wrong.');
  }
  const issuerInfo = await rpcRequest('account_info', [{ account: String(preRow.issuer), ledger_index: 'validated' }]);
  const issuerData = issuerInfo.account_data as { Flags?: number; RegularKey?: string } | undefined;
  const poolInfo = await rpcRequest('account_info', [{ account: String(preRow.escrow), ledger_index: 'validated' }]);
  const poolData = poolInfo.account_data as { Flags?: number; RegularKey?: string } | undefined;
  for (const [label, data] of [['issuer', issuerData], ['pool', poolData]] as const) {
    if (!data || (Number(data.Flags ?? 0) & 0x00100000) === 0 || data.RegularKey !== BLACKHOLE) {
      throw new Error(`Presale ${label} keys are not blackholed on-chain.`);
    }
  }
  const ammInfo = await rpcRequest('amm_info', [
    { asset: { currency: 'XRP' }, asset2: { currency: String(preRow.currency_code), issuer: String(preRow.issuer) } },
  ]);
  const amm = ammInfo.amm as { amount?: string; amount2?: { value?: string } } | undefined;
  if (amm?.amount !== '20000000' || amm?.amount2?.value !== '40000000') {
    throw new Error(`Presale AMM pool is wrong: ${JSON.stringify(amm)}`);
  }
  for (const [label, address] of [['trader', traderWallet.address], ['trader2', trader2Wallet.address]] as const) {
    let held = 0;
    for (let i = 0; i < 20; i += 1) {
      held = await readLineBalance(address, String(preRow.issuer), String(preRow.currency_code));
      if (held === 20_000_000) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (held !== 20_000_000) throw new Error(`Presale investor ${label} holds ${held} tokens, expected 20000000.`);
  }
  const preEscrow = db.prepare('SELECT * FROM dev_escrows WHERE token_id = ?').get(String(preRow.token_id)) as
    | Record<string, string | number>
    | undefined;
  if (!preEscrow || preEscrow.status !== 'pending' || preEscrow.owner !== preRow.escrow || preEscrow.destination !== botAddress) {
    throw new Error('Presale dev escrow row is missing or has the wrong owner or destination.');
  }
  if (Number(preEscrow.amount) !== 20_000_000) throw new Error('Presale dev escrow amount is not 20% of supply.');
  if (Number(preEscrow.finish_after) !== escrowLaunchAt + 14 * 86400) {
    throw new Error('Presale dev escrow release time is not 2 weeks after launch.');
  }
  console.log('PASS presale launched: 20 XRP AMM pool, 2 investors hold 20,000,000 tokens each, dev tokens escrowed for 2 weeks, issuer and pool keys burned.');

  from = mark();
  await userText('/presales');
  const preStatsMsg = await waitForMessage('presales stats after launch', (m) => m.chat_id === USER_ID && m.text.includes('Presales on Testnet'), from);
  assertIncludes('Presales stats after launch', preStatsMsg.text, [
    'Total XRP raised in presales: <b>20 XRP</b>',
    'Projects launched with presales: <b>1</b>',
    'Live presales: <b>0</b>',
    '20 / 20 XRP (100%) · live on AMM',
  ]);
  console.log('PASS /presales shows 20 XRP raised, 1 launched presale and the token live on the AMM.');

  /* 12d. Refund path: a second presale misses its soft cap and refunds the contribution */
  await ensureDevSpendable(BigInt(12_000_000));
  from = mark();
  await userText('/launch');
  const rfMode = await waitForMessage('refund presale mode', (m) => m.text.includes('Choose how you want to launch'), from);
  await click('launch:mode:presale', rfMode.message_id);
  await waitForMessage('refund presale step 1', (m) => m.text.includes('Presale step 1'), from);
  await userText('Ember Refund Token');
  await waitForMessage('refund presale step 2', (m) => m.text.includes('Step 2 of 12'), from);
  await userText('BOTRFN');
  const rfDesc = await waitForMessage('refund presale step 3', (m) => m.text.includes('Step 3 of 12'), from);
  from = mark();
  await click('flow:skip:description', rfDesc.message_id);
  const rfSupply = await waitForMessage('refund presale step 4', (m) => m.text.includes('Presale step 4'), from);
  from = mark();
  await click('flow:supply:100000000', rfSupply.message_id);
  const rfDev = await waitForMessage('refund presale step 5', (m) => m.text.includes('Presale step 5'), from);
  from = mark();
  await click('flow:dev:10', rfDev.message_id);
  await waitForMessage('refund presale goal', (m) => m.text.includes('Presale step 6'), from);
  await userText('20');
  const rfSoftCap = await waitForMessage('refund presale soft cap', (m) => m.text.includes('Presale step 7'), from);
  from = mark();
  await click('presale:softcap:goal', rfSoftCap.message_id);
  await waitForMessage('refund presale duration', (m) => m.text.includes('Presale step 8'), from);
  await userText('1');
  const rfLock = await waitForMessage('refund presale lock', (m) => m.text.includes('Presale step 9'), from);
  from = mark();
  await click('presale:lock:30', rfLock.message_id);
  const rfLogo = await waitForMessage('refund presale logo', (m) => m.text.includes('Presale step 10'), from);
  from = mark();
  await click('flow:skip:logo', rfLogo.message_id);
  const rfWeb = await waitForMessage('refund presale website', (m) => m.text.includes('Presale step 11'), from);
  from = mark();
  await click('flow:skip:website', rfWeb.message_id);
  const rfTw = await waitForMessage('refund presale twitter', (m) => m.text.includes('Presale step 12'), from);
  from = mark();
  await click('flow:skip:twitter', rfTw.message_id);
  const rfTg = await waitForMessage('refund presale telegram', (m) => m.text.includes('Presale step 13'), from);
  from = mark();
  await click('flow:skip:telegram', rfTg.message_id);
  const rfConfirm = await waitForMessage('refund presale confirm', (m) => m.text.includes('Final check: create the $BOTRFN presale?'), from);
  assertIncludes('Refund presale confirm', rfConfirm.text, [
    'Dev allocation: <b>10%</b> · 10,000,000 BOTRFN',
    'Dev lock: <b>1 month</b> after the token goes live',
    'Presale investors: <b>45%</b> · 45,000,000 BOTRFN',
    'AMM pool: <b>45%</b> · 45,000,000 BOTRFN',
    'Soft cap: <b>20 XRP</b>',
    'Presale duration: <b>1 hour</b>',
  ]);
  from = mark();
  await click('presale:confirm', rfConfirm.message_id);
  await waitForMessage('refund presale live', (m) => m.text.includes('<b>Presale live: $BOTRFN</b>'), from, 150_000);
  await waitForMessage(
    'refund presale live alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale live: $BOTRFN'),
    presaleMark,
  );
  db = new DatabaseSync(DB_PATH);
  const rfRow = db.prepare("SELECT * FROM presales WHERE ticker = 'BOTRFN'").get() as Record<string, string | number | null> | undefined;
  if (!rfRow || rfRow.status !== 'live') throw new Error('Refund presale was not saved as live.');
  const refundId = String(rfRow.id);

  from = mark();
  await userTextAs(TRADER2_ID, '/presales');
  const rfList = await waitForMessage(
    'presales list for refund presale',
    (m) => m.chat_id === TRADER2_ID && m.text.includes('$BOTRFN — Ember Refund Token'),
    from,
  );
  from = mark();
  await clickAs(TRADER2_ID, `presale:view:${refundId}`, rfList.message_id);
  const rfDetail = await waitForMessage(
    'refund presale detail',
    (m) => m.chat_id === TRADER2_ID && m.text.includes('<b>$BOTRFN — Ember Refund Token</b>'),
    from,
  );
  from = mark();
  await clickAs(TRADER2_ID, `presale:contribute:${refundId}`, rfDetail.message_id);
  await waitForMessage('refund contribute prompt', (m) => m.chat_id === TRADER2_ID && m.text.includes('<b>Contribute to $BOTRFN</b>'), from);
  from = mark();
  await userTextAs(TRADER2_ID, '5');
  const rfContrib = await waitForMessage('refund contribution', (m) => m.chat_id === TRADER2_ID && m.text.includes('<b>Contribution confirmed: $BOTRFN</b>'), from, 60_000);
  assertIncludes('Refund presale contribution', rfContrib.text, ['Sent: <b>5 XRP</b>', 'Presale raised: <b>5 / 20 XRP</b> (25%)']);
  await waitForMessage(
    'refund presale 25% alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale 25% filled: $BOTRFN'),
    presaleMark,
  );

  const balanceBeforeRefund = await balanceOf(trader2Wallet.address);
  db.prepare('UPDATE presales SET ends_at = ? WHERE id = ?').run(String(Math.floor(Date.now() / 1000) - 5), refundId);
  const refundAlert = await waitForMessage(
    'presale refunded group alert',
    (m) => m.chat_id === '@emberlaunchpad' && m.text.includes('Presale failed: $BOTRFN'),
    presaleMark,
    120_000,
  );
  assertIncludes('Refunded group alert', refundAlert.text, [
    'Soft cap not met — all XRP was sent back to contributors',
    'Raised: <b>5 XRP</b> (25%)',
  ]);

  db = new DatabaseSync(DB_PATH);
  const rfAfter = db.prepare('SELECT * FROM presales WHERE id = ?').get(refundId) as Record<string, string | number | null>;
  if (rfAfter.status !== 'refunded') throw new Error(`Presale should be refunded, got ${rfAfter.status}.`);
  const rfContribs = db.prepare('SELECT * FROM presale_contributions WHERE presale_id = ?').all(refundId) as Array<Record<string, string | null>>;
  if (rfContribs.length !== 1 || rfContribs[0].status !== 'refunded' || !rfContribs[0].refund_tx_hash) {
    throw new Error('Contribution was not marked refunded with a transaction hash.');
  }
  const refundTx = await rpcTx(String(rfContribs[0].refund_tx_hash));
  const refundMeta = refundTx.meta as { TransactionResult?: string } | undefined;
  if (
    refundTx.TransactionType !== 'Payment' ||
    refundTx.Account !== rfAfter.escrow ||
    refundTx.Destination !== trader2Wallet.address ||
    String(refundTx.Amount) !== '5000000' ||
    refundMeta?.TransactionResult !== 'tesSUCCESS' ||
    refundTx.validated !== true
  ) {
    throw new Error('Refund is not a validated 5 XRP payment from the presale escrow to the contributor.');
  }
  let refundDelta = 0;
  for (let i = 0; i < 20; i += 1) {
    refundDelta = Number((await balanceOf(trader2Wallet.address)) - balanceBeforeRefund);
    if (refundDelta === 5_000_000) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (refundDelta !== 5_000_000) throw new Error(`Contributor balance changed by ${refundDelta} drops after the refund, expected 5000000.`);

  from = mark();
  await userTextAs(TRADER_ID, '/presales');
  const finalStats = await waitForMessage(
    'presales stats after refund',
    (m) => m.chat_id === TRADER_ID && m.text.includes('Presales on Testnet'),
    from,
  );
  assertIncludes('Presales stats after refund', finalStats.text, [
    'Total XRP raised in presales: <b>20 XRP</b>',
    'Projects launched with presales: <b>1</b>',
    'Live presales: <b>0</b>',
    '$BOTPRE — Ember Presale Token',
    '20 / 20 XRP (100%) · live on AMM',
  ]);
  if (finalStats.text.includes('$BOTRFN')) throw new Error('Refunded presale should not show in the active list.');
  console.log('PASS missed soft cap refunded 5 XRP to the contributor wallet, posted the refund alert, and stats exclude the refunded XRP.');

  console.log('\nPASS: Telegram bot smoke test completed.');
}

const run = async () => {
  try {
    await main();
  } catch (error) {
    console.error('\nFAIL:', error instanceof Error ? error.message : error);
    if (botLog) console.error('\nBot log tail:\n' + botLog.slice(-2500));
    process.exitCode = 1;
  } finally {
    bot?.kill('SIGTERM');
    telegramServer.closeAllConnections();
    telegramServer.close();
    await new Promise((resolve) => setTimeout(resolve, 700));
    bot?.kill('SIGKILL');
    cleanupFiles();
    process.exit(process.exitCode ?? 0);
  }
};

void run();
